// `@freecorps/ember-testing/convex-test` (PLAN §22 L8): the `convex-test` API (0.0.76) over `emberTest`, so a Convex test
// suite ports almost mechanically. Same names and the same timer model:
//
//   import { convexTest } from "@freecorps/ember-testing/convex-test";
//   const t = convexTest(schema, import.meta.glob("../ember/**/*.ts"));
//   await t.mutation(api.messages.send, { body: "hi" });
//   const asSarah = t.withIdentity({ name: "Sarah" });
//   vi.useFakeTimers();
//   await t.mutation(api.jobs.later, {});           // schedules something in 10 s
//   vi.advanceTimersByTime(10_000);                  // its timer fires: the job starts
//   await t.finishInProgressScheduledFunctions();    // ...and is awaited
//   await t.finishAllScheduledFunctions(vi.runAllTimers);
//
// Differences from convex-test (README, "Porting a convex-test suite"):
// - the db API is synchronous (PLAN D6): `await ctx.db.get(id)` still works (awaiting a value), but the app's handlers
//   must be. `t.run(async (ctx) => ...)` is one mutation across its awaits, as in convex-test (held-run.ts);
// - one shard per name (`<kind>:<key>`), as in `emberTest`: calls route by the function's shard argument, else
//   `global:main`;
// - files are in memory (`ctx.storage` of actions and of `t.run`, as `emberTest`), and `sha256` is hex. Their rules are Convex's
//   unless the app says otherwise (`defineApp({ storage })`): the same bytes stored twice are two files, one that no document
//   names stays, and one that a document names can be deleted;
// - `t.registerComponent` takes Ember components, before the first call (register-component.ts), and Better Auth's
//   (`@freecorps/ember-auth/test`, test-auth.ts), which only the test's own code calls. With it the app's functions have
//   `ctx.authCommands`, applied by the `finish*ScheduledFunctions`, and `ctx.authAdmin`; without it both are errors;
// - `ctx.db.system` is there for the test's own code (`t.run`, functions given to `t.query` and `t.mutation`), not for the
//   app's functions, which have none on Ember (`ctx.scheduler.get/list`, `ctx.storage.getMetadata`);
// - `transactionLimits`: `documentsRead`, `bytesRead` and `bytesWritten` are the app's limits in that test. Convex's others check
//   nothing, as Ember has no such limit, and a warning names them;
// - not supported, each with an error that says what to do: `t.withRequestMetadata`, `t.jwks`, `defineTestApp`, no schema
//   or no modules;
// - identities: `withIdentity({ subject, issuer, tokenIdentifier, name, email, ...claims })` becomes an Ember
//   identity `{ subject, issuer, claims: { tokenIdentifier, name, email, ...claims } }` (the shape the server sees).

import type { ActionCtx, AnyDataModel, AppClaims, AppDefinition, DataModelFromSchema, GenericDataModel, GenericShards, GenericTables, HttpRouter, Identity, Job, Limits, ReplicaTableSpec, SchemaDefinition, TriggersDefinition } from "@freecorps/ember-server";
import type { ArgsAndOptions, ErrorSpec, FunctionReference, ShardSpec, Visibility } from "@freecorps/ember-values";
import { anyComponents, DEFAULT_LIMITS, EmberError, getFunctionName, isAppDefinition, isAppError, MAX_LIMITS } from "@freecorps/ember-server";
import { exported } from "./exported.ts";
import { lenientBeforeHarness, openHarnessEnv } from "./harness-env.ts";
import { AUTH_HOST, type AuthHost, CALL_APP, CTX_CALLS, CtxCalls, DUE, ENV_OPEN, FILE_RULES, type FileRules, type FileRulesDefault, type HeldKind, type HeldMutationCtx, type HeldQueryCtx, type HeldRunCtx, type HeldRunner, HELD_WAIT, type OfAnyApp, RUN_ACTION, RUN_HELD, SHARD } from "./held-run.ts";
import { emberTest, type EmberTest } from "./index.ts";
import { authOpener, checkRegistration, type RegisteredComponent, withRegistered } from "./register-component.ts";
import { convexSigner } from "./storage.ts";
import { AuthOfTest, notes } from "./test-auth.ts";
import { thrown } from "./thrown.ts";

lenientBeforeHarness();

export type { ScheduledFunctionDoc, StorageDoc, SystemQuery, SystemReader } from "./system-tables.ts";

type Ref<T extends "query" | "mutation" | "action"> = FunctionReference<T, Visibility, object, unknown, ErrorSpec, ShardSpec | null>;
type Options = { shard?: string };

/**
 * The app's modules: `import.meta.glob("../ember/**\/*.ts")` (lazy loaders by path, what convex-test takes), or
 * loaded modules by path (`{ messages, "chat/rooms": rooms }`).
 */
export type ConvexTestModules = Record<string, object | (() => Promise<unknown>)>;

/** convex-test's `withIdentity` argument: the `UserIdentity` fields, all optional, plus custom claims. */
export type TestIdentity = {
  subject?: string;
  issuer?: string;
  tokenIdentifier?: string;
  name?: string;
  email?: string;
  [claim: string]: unknown;
};

type InlineFn = (ctx: never, args: never) => unknown;
type AnySchema = SchemaDefinition<GenericTables, GenericShards>;
/** Where `onShard` of `@freecorps/ember-auth` looks for how a call is made (its on-shard.ts). */
const OUTSIDE_CALL: unique symbol = Symbol.for("ember.outsideCall") as never;
/** As the runtime's `isValidShardName`. */
const SHARD_NAME = /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/;
/** The tables that Ember adds: Better Auth's (what `options.replicas` brings), and those of the app's projections. */
type Added = `auth:${string}` | `projection:${string}`;
/**
 * The app's own tables of a data model, and any of `Added`. The `DataModel` of `_generated` names those and `typeof schema`
 * does not: like this the two make the same `t`, as they do in Convex, whose schema has them all.
 */
type AppTables<DM> = string extends keyof DM ? AnyDataModel : { [T in keyof DM as T extends Added ? never : T]: DM[T] } & { [table in Added]: AnyDataModel[string] };
type DataModelOf<S> = S extends SchemaDefinition<infer T, infer _> ? (string extends keyof T ? AnyDataModel : AppTables<DataModelFromSchema<S>>) : AnyDataModel;

/** `ctx` of `t.run`: a mutation's (synchronous db, scheduler), and `ctx.storage.store` and `get`, asynchronous as an action's. */
export type TestRunCtx<DM extends GenericDataModel = AnyDataModel> = OfAnyApp<HeldRunCtx<DM>>;
/** `ctx` of a function given to `t.query` and `t.mutation`. */
export type TestQueryCtx<DM extends GenericDataModel = AnyDataModel> = OfAnyApp<HeldQueryCtx<DM>>;
export type TestMutationCtx<DM extends GenericDataModel = AnyDataModel> = OfAnyApp<HeldMutationCtx<DM>>;
/** What follows a function given in the call: its second argument, and the shard. */
type InlineRest = [args?: Record<string, unknown>, options?: Options];

interface Calls<DM extends GenericDataModel> {
  /**
   * A query of the app, or one written here (`t.query(async (ctx) => ...)`): it may be asynchronous, and nothing else of
   * the harness runs meanwhile.
   */
  query<R>(fn: (ctx: TestQueryCtx<DM>, args: Record<string, unknown>) => R | Promise<R>, ...rest: InlineRest): Promise<R>;
  query<Q extends Ref<"query">>(ref: Q, ...rest: ArgsAndOptions<Q, Options>): Promise<Q["_returnType"]>;
  /** A mutation of the app, or one written here: one transaction, as `run`, without its `ctx.storage.store` and `get`. */
  mutation<R>(fn: (ctx: TestMutationCtx<DM>, args: Record<string, unknown>) => R | Promise<R>, ...rest: InlineRest): Promise<R>;
  mutation<M extends Ref<"mutation">>(ref: M, ...rest: ArgsAndOptions<M, Options>): Promise<M["_returnType"]>;
  /** An action of the app, or one written here. */
  action<R>(fn: (ctx: ActionCtx<DM, AppClaims>, args: Record<string, unknown>) => R | Promise<R>, ...rest: InlineRest): Promise<R>;
  action<A extends Ref<"action">>(ref: A, ...rest: ArgsAndOptions<A, Options>): Promise<A["_returnType"]>;
  /**
   * Runs `fn` as one mutation (set up or inspect data), whatever it awaits: an error undoes all of it, files included,
   * and the harness's other calls wait until it ends. Inside it, use its `ctx` and not `t`.
   */
  run<R>(fn: (ctx: TestRunCtx<DM>) => R | Promise<R>, opts?: Options): Promise<R>;
  /**
   * The same backend, calling as this identity. `session` (Ember's own): what the session store says of the caller now, which a
   * `sensitive` mutation or action asks at every call. `null`: the session ended, and they are refused (`unauthenticated`).
   * An identity: they run with it, and every other function with the first. Its `subject` and `issuer` are the first's, unless given.
   */
  withIdentity(identity: TestIdentity, now?: { session?: TestIdentity | null | undefined }): Calls<DM>;
  /** The app's HTTP routes (`http` module's default export): `t.fetch("/webhook", { method: "POST", body })`. */
  fetch(pathQueryFragment: string, init?: RequestInit): Promise<Response>;
  /**
   * Waits for the scheduled functions that already started (their timers fired), and what they start meanwhile. A command
   * of `ctx.authCommands` is one: due as soon as its mutation commits. So is the delivery of the rows of a `.due()` index
   * whose time has come at the test's clock.
   */
  finishInProgressScheduledFunctions(): Promise<void>;
  /**
   * Runs scheduled functions until none is left: `advanceTimers` (e.g. `vi.runAllTimers`) fires the due timers, then
   * the started ones are awaited, in fewer than `maxIterations` rounds (else it throws: a job that always reschedules). A round
   * is a set of functions that ran; a turn that only waits for a timer is none. It is
   * called again and again while one runs, which may wait for a timer itself. As in convex-test, a function whose timer
   * `advanceTimers` cannot fire (scheduled for later, before `vi.useFakeTimers()`) is left out, without an error. The commands
   * of `ctx.authCommands` are applied too, and the `onComplete` of each runs. The rows of a `.due()` index are delivered once the
   * test's clock is at their time; it is no timer, so a row due later stays (`vi.advanceTimersByTime` first). The other shards then have what was written in
   * `.replicated()` tables.
   */
  finishAllScheduledFunctions(advanceTimers: () => void, maxIterations?: number): Promise<void>;
  /** The `emberTest` underneath (`scheduled()`, `engine(shard)`, ...), once the modules are loaded. */
  ember(): Promise<EmberTest>;
  /**
   * Clears the timers of jobs not run yet (a job's timer that fires afterwards runs nothing) and closes the harness
   * underneath (`EmberTest.close`: its SQLite databases); later calls throw. E.g. `afterEach(() => t.close())`.
   * Timers never keep the process alive (`unref`). Also `using t = ...`, or `await using` to wait for the scheduled
   * functions already in progress first.
   */
  close(): void;
  /** Not supported: Ember's functions do not see the request. Throws. */
  withRequestMetadata(metadata: { ip?: string | null; userAgent?: string | null }): never;
  /** Not supported: Ember has no `ctx.auth.signJwt`. Throws. */
  jwks(): never;
  [Symbol.dispose](): void;
  [Symbol.asyncDispose](): Promise<void>;
}

interface Root<DM extends GenericDataModel> extends Calls<DM> {
  /**
   * Installs an Ember component in the app under test: its schema, and a glob of its folder (`{ component }` will do), one of
   * whose modules exports it. A published component has `register(t, name?)` in its test entry. Before the first call
   * of `t`. An install of `ember.config.ts` under that name stays as it is, with its config.
   *
   * @returns References to the component's functions.
   */
  registerComponent<Api = unknown>(name: string, schema: AnySchema, modules: ConvexTestModules): Api;
  /** The same backend, calling as this identity. */
  withIdentity(identity: TestIdentity, now?: { session?: TestIdentity | null | undefined }): Root<DM>;
}

/** What a test calls, over a data model (the `DataModel` of `_generated/server`): what `t.withIdentity(...)` gives. */
export type TestConvexForDataModel<DM extends GenericDataModel> = Calls<AppTables<DM>>;
/** What `convexTest(...)` gives, over a data model: it installs components too. */
export type TestConvexRoot<DM extends GenericDataModel> = Root<AppTables<DM>>;
/** The former name of `TestConvexRoot`, which Convex keeps. */
export type TestConvexForDataModelAndIdentity<DM extends GenericDataModel> = TestConvexRoot<DM>;

/** `TestConvex<typeof schema>`, as Convex's: the `t` of a helper that takes one. */
export interface TestConvex<S extends AnySchema = AnySchema> extends Root<DataModelOf<S>> {
  /** The same backend, calling as this identity. */
  withIdentity(identity: TestIdentity, now?: { session?: TestIdentity | null | undefined }): TestConvex<S>;
}

/** `register` of a component's test entry, `(t, name)`: `Api` is what it answers, the references to its functions. */
export type ComponentRegistration<Api> = (t: TestConvexRoot<AnyDataModel>, name: string) => Api | void;

export interface ConvexTestOptions {
  /** Shard of calls that name none and do not route. Default `global:main`. */
  defaultShard?: string;
  /** `ctx.env` of actions. */
  env?: Record<string, unknown>;
  /**
   * `ember/ember.config.ts`'s default export: its components are composed in (`EmberTestOptions.app`). Default: the
   * `ember.config` module's, when `modules` has it.
   */
  app?: AppDefinition;
  /** `ember/triggers.ts`'s default export. Default: the `triggers` module's, when `modules` has it. */
  triggers?: TriggersDefinition;
  /** Replica tables (`EmberTestOptions.replicas`), e.g. `authReplicaTables(authConfig)`. */
  replicas?: ReplicaTableSpec[];
  /** Project limits, as `defineApp({ limits })`. */
  limits?: Partial<Limits>;
  /**
   * How many Auth shards the test's Better Auth has (`register(t)`): with more than one, `ctx.authCommands` and
   * `ctx.authAdmin` refuse what they refuse in production. Default: `ember.shards` of `ember/auth.config.ts`, else 1.
   */
  authShards?: number;
}

/** Module paths that are not function modules. */
const SKIP = /(^|\/)(_generated\/|schema$|crons$|auth\.config$|convex\.config$|ember\.config$|[^/]*\.(test|spec)$)/;

/**
 * Module path → function module path: the extension goes, and the folder the paths share (the one holding
 * `_generated/` when there is one), so `"../ember/chat/rooms.ts"` becomes `"chat/rooms"`.
 */
export function modulePaths(keys: readonly string[]): Map<string, string> {
  const clean = keys.map((k) => k.replace(/\\/g, "/").replace(/\.(m|c)?(t|j)sx?$/, ""));
  let root = "";
  const gen = clean.find((k) => k.includes("_generated/"));
  if (gen) root = gen.slice(0, gen.indexOf("_generated/"));
  else if (clean.length) {
    const dirs = clean.map((k) => k.slice(0, k.lastIndexOf("/") + 1));
    root = dirs.reduce((a, b) => {
      let i = 0;
      while (i < a.length && i < b.length && a[i] === b[i]) i++;
      return a.slice(0, a.lastIndexOf("/", i - 1) + 1);
    });
  }
  const out = new Map<string, string>();
  keys.forEach((k, i) => {
    const c = clean[i]!;
    const name = c.startsWith(root) ? c.slice(root.length) : c.replace(/^(\.\.?\/)+/, "");
    out.set(k, name);
  });
  return out;
}

/** convex-test's `withIdentity` defaults: issuer `https://convex.test`, a subject derived from the fields. */
export function toIdentity(i: TestIdentity): Identity {
  const { subject, issuer, tokenIdentifier, ...rest } = i;
  const sub = subject ?? `test_${hash(JSON.stringify(i))}`;
  const iss = issuer ?? "https://convex.test";
  return { subject: sub, issuer: iss, claims: { tokenIdentifier: tokenIdentifier ?? `${iss}|${sub}`, ...rest } };
}

function hash(s: string): string {
  let h = 2166136261;
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return (h >>> 0).toString(36);
}

const unsupported = (what: string, instead: string): never => {
  throw new Error(`${what} is not supported by Ember's convexTest: ${instead}`);
};

/** Not supported: throws. Components come from the app's ember.config.ts, and `t.registerComponent`. */
export function defineTestApp(..._: unknown[]): never {
  return unsupported("defineTestApp", "call convexTest in each test: it installs the components of the ember.config.ts among its modules, and of its option `app`");
}

/** `ember.shards` of an app whose Better Auth the test has not registered, or why nobody can say. */
async function shardsOf(module: { path: string; load: () => Promise<unknown> } | undefined, env: Record<string, unknown>): Promise<number | string> {
  if (!module) return "there is no ember/auth.config.ts among convexTest's modules";
  try {
    const config = ((await module.load()) as { default?: { __emberAuth?: unknown; factory?: (env: Record<string, unknown>) => unknown } }).default;
    if (config?.__emberAuth !== true) return `${module.path} has no defineAuth(...) as its default export`;
    const { ember } = (typeof config.factory === "function" ? config.factory(env) : config) as { ember?: { shards?: number } };
    return ember?.shards ?? 1;
  } catch (e) {
    return `${module.path} could not be read (${e instanceof Error ? e.message : String(e)})`;
  }
}

/** What a transaction of Convex has a limit of, and one of Ember has not (`remaining` is `Infinity` there, or it is not counted). */
const UNLIMITED = ["databaseQueries", "documentsWritten", "functionsScheduled", "scheduledFunctionArgsBytes", "filesWritten", "fileWriteBytes", "filesRead", "fileReadBytes"] as const;
/**
 * convex-test's `transactionLimits`: `true` and `{}` are the app's limits, `false` too (they always hold). Values are the limits of
 * this test, by Convex's names or by Ember's (`Limits`).
 */
export type TransactionLimits = boolean | (Partial<Record<(typeof UNLIMITED)[number], number>> & Partial<Limits>);

/** The app's `limits` in a test that has `transactionLimits`, those of `option` over them. */
function limitsOfTest(given: Exclude<TransactionLimits, boolean>, app: Partial<Limits> | undefined, option: Partial<Limits> | undefined): Partial<Limits> {
  const own: Partial<Limits> = {};
  for (const [k, x] of Object.entries(given) as Array<[keyof Limits, unknown]>) {
    if (x === undefined || !Object.hasOwn(MAX_LIMITS, k)) continue;
    // (A share of one of Convex's limits may be no integer. More than Ember's ceiling: the ceiling, which is no less than was asked for.)
    if (typeof x !== "number" || !(x >= 1)) throw new Error(`convexTest: transactionLimits.${k} must be a number of 1 or more`);
    own[k] = Math.min(Math.floor(x), MAX_LIMITS[k]);
  }
  // A document takes more than one SQLite row to read: what the test says of documents is what stops it, not the rows.
  if (own.documentsRead !== undefined) own.rowsRead ??= Math.min(MAX_LIMITS.rowsRead, Math.max(app?.rowsRead ?? DEFAULT_LIMITS.rowsRead, own.documentsRead * 4));
  return { ...own, ...Object.fromEntries(Object.entries(option ?? {}).filter(([, x]) => x !== undefined)) };
}
function checkTransactionLimits(given: Exclude<TransactionLimits, boolean>): void {
  const known = [...Object.keys(MAX_LIMITS), ...UNLIMITED];
  if (typeof given !== "object" || given === null || Array.isArray(given)) throw new Error("convexTest: transactionLimits must be a boolean or an object");
  for (const k of Object.keys(given)) if (!known.includes(k)) throw new Error(`convexTest: unknown transactionLimits.${k} (known: ${known.join(", ")})`);
  limitsOfTest(given, undefined, undefined);
  const idle = UNLIMITED.filter((k) => given[k] !== undefined);
  if (idle.length) console.warn(`convexTest: transactionLimits.${idle.join(", .")} ${idle.length > 1 ? "check" : "checks"} nothing: Ember has no such limit, in production either (ctx.meta.getTransactionMetrics() says Infinity, or does not have it). What is written is limited by \`limits: { rowsWritten }\`, in rows: one for a document and one for each index.`);
}

const needsAuth = "this test has no Better Auth: import { register } from \"@freecorps/ember-auth/test\"; register(t), right after convexTest(...), with ember/auth.config.ts among its modules";

/** convex/values' `stringifyValueForError` (1.52): what a `ConvexError` says of a `data` that is no string. */
function convexMessage(data: unknown): string {
  const text = JSON.stringify(data, (_, x: unknown) => (x === undefined ? "undefined" : typeof x === "bigint" ? `${x}n` : x)) ?? "undefined";
  return text.length > 16_384 ? `${text.slice(0, 16_370)}[...truncated]` : text;
}
/**
 * An error of the app as a test of a Convex suite reads it: the `.message` of a `ConvexError` is its `data`, as JSON
 * (`rejects.toThrow(/FORBIDDEN/)`). In production, and in the app's own code here, it is the text that Ember has.
 */
function asConvexError(e: unknown): unknown {
  if (e instanceof Error && isAppError(e) && e.data !== undefined) e.message = (typeof e.data === "string" ? e.data : convexMessage(e.data)) + (notes.get(e) ?? "");
  return e;
}

/** As fast as they come, whatever fakes the timers later. */
const nativeSetTimeout = globalThis.setTimeout;
const realSetTimeout = nativeSetTimeout.bind(globalThis);
const realClearTimeout = globalThis.clearTimeout.bind(globalThis);
/** What the console says, once per test, when Convex's rule for files made a difference and the app does not say that it has it. */
const FILE_RULE_WARNINGS: Record<keyof FileRules, string> = {
  fileIds: 'convexTest: the same bytes were stored twice, and each `store` gave an id of its own, as in Convex. In production the second gives the id of the first, until ember.config.ts has defineApp({ storage: { fileIds: "unique" } }).',
  unreferenced: 'convexTest: a file that no v.file() field names is still there a day later, as in Convex. In production it is deleted, until ember.config.ts has defineApp({ storage: { unreferenced: "keep" } }).',
  deleteInUse: 'convexTest: `ctx.storage.delete` took a file that a document still names, or threw for one that is not there, as in Convex. In production it throws FileInUse for the first and nothing for the second, until ember.config.ts has defineApp({ storage: { fileIds: "unique", deleteInUse: "allow" } }).',
};

/** Of whatever `Date` is at the call. (Out here: made in a test's scope it would hold the test, `openTestAuth`.) */
const wallClock = () => Date.now();
/** How far ahead a job is that no test waits for in real time. */
const FAR_MS = 60_000;
/** (Out here: made in a test's scope it would hold the test.) */
const weakly = (run: () => void) => {
  const ref = new WeakRef(run);
  return () => ref.deref()?.();
};
/** convex-test's: turns of the event loop without a function running, before a timer that has not fired is given up. */
const MAX_IDLE_TURNS = 20;
/**
 * Turns without a function running while a command of `ctx.authCommands` waits and the clock moves towards it. Under real timers one
 * takes a millisecond or more, so that the first wait of a command that is tried again, a second, fits.
 */
const MAX_COMMAND_TURNS = 2_000;
/** `items`, the first ten of them. */
const some = (items: string[]) => items.slice(0, 10).join(", ") + (items.length > 10 ? ` and ${items.length - 10} more` : "");

/**
 * convex-test's `convexTest(schema, modules)` and `convexTest({ schema, modules })` over `emberTest`: the real engine over
 * node:sqlite, the clock is `Date.now()` (vitest fake timers move it) and each scheduled job gets a `setTimeout` at its
 * time, as in convex-test. A scheduled function that fails is printed, marked `failed` (`ctx.scheduler.get`), and does not
 * throw here.
 */
export function convexTest<S extends AnySchema>(schema: S, modules?: ConvexTestModules, opts?: ConvexTestOptions): TestConvex<S>;
export function convexTest<S extends AnySchema>(options: ConvexTestOptions & { schema: S; modules?: ConvexTestModules; /** Values are the limits of this test. Nothing to turn on or off: the limits of the app always hold, as in production. */ transactionLimits?: TransactionLimits }): TestConvex<S>;
export function convexTest(first: AnySchema | (ConvexTestOptions & { schema: AnySchema; modules?: ConvexTestModules; transactionLimits?: TransactionLimits }), second?: ConvexTestModules, third?: ConvexTestOptions): TestConvex {
  const { schema, modules, transactionLimits, ...opts } = first && !("tables" in first) ? first : { schema: first, modules: second, transactionLimits: undefined, ...third };
  if (!schema) throw new Error("convexTest: no schema. An Ember app always has one: pass ember/schema.ts's default export");
  const ownLimits = typeof transactionLimits === "boolean" ? undefined : transactionLimits;
  if (ownLimits !== undefined) checkTransactionLimits(ownLimits);
  const inProgress = new Set<Promise<void>>();
  const track = (work: Promise<unknown>) => {
    const p: Promise<void> = work.then(
      () => void inProgress.delete(p),
      (e: unknown) => {
        inProgress.delete(p);
        throw e;
      },
    );
    inProgress.add(p);
  };
  // (Before the modules load: what they read then is this env too.)
  const closeEnv = openHarnessEnv(opts.env, true);
  const calls = new CtxCalls();
  /** How often each scheduled function ran, and the commands of each shard were sent. */
  const ran = new Map<string, number>();
  const runs = (what: string) => void ran.set(what, (ran.get(what) ?? 0) + 1);
  const total = () => [...ran.values()].reduce((a, b) => a + b, 0);
  /** Whether something ran since `finishAllScheduledFunctions` last gave the shards the rows of `.replicated()` tables. */
  let unsynced = true;
  let base: EmberTest | undefined;
  /** Those that have not fired, with what they run. */
  const timers = new Map<ReturnType<typeof setTimeout>, () => void>();
  let closed = false;
  const close = () => {
    closed = true;
    for (const t of timers.keys()) clearTimeout(t);
    timers.clear();
    base?.close();
    auth?.close();
    closeEnv();
  };
  /**
   * `run` at `at`, unless closed. A real timer far ahead never holds the test process open (fake ones have no unref), nor the
   * databases of a test that is over: only `t` holds what it runs. Under fake timers it does hold them, since a test may drop
   * `t` and move the clock to the job.
   */
  const later = (at: number, run: () => void) => {
    const ms = Math.max(0, at - Date.now());
    const due = () => {
      timers.delete(timer);
      if (!closed) run();
    };
    const timer = setTimeout(ms >= FAR_MS && globalThis.setTimeout === nativeSetTimeout ? weakly(due) : due, ms);
    (timer as { unref?: () => void }).unref?.();
    timers.set(timer, due);
    return timer;
  };
  const start = ({ id, fn, runAt }: Job) => {
    // Started on the next microtask, not inside the timer callback: `vi.runAllTimers()` then fires only the timers
    // that exist now, and the timers the job arms wait for the next round (as in convex-test).
    unsynced = true;
    runs(fn);
    calls.heard();
    track(
      Promise.resolve()
        // The rows that were due before it. (Those that never end are the error of `startDue`, not of this job.)
        .then(() => (base as EmberTest & HeldRunner)[DUE].before(runAt).catch(() => undefined))
        .then(() => base!.runScheduled(id))
        .then(
          () => {
            // Not run (its shard is not registered yet): it is due again later.
            const again = closed ? undefined : base!.scheduled().find((j) => j.id === id);
            if (again) arm(again);
          },
          // (Recorded as `failed` by emberTest.)
          (e: unknown) => {
            if (!closed) console.error(`Error when running scheduled function ${fn}`, explained(thrown.get(e as object) ?? e));
          },
        ),
    );
  };
  const arm = (job: Job) => {
    if (closed) return;
    later(job.runAt, () => {
      // A cancelled job is gone from `scheduled()`: its timer starts nothing (runScheduled would be a no-op).
      if (base!.scheduled().some((j) => j.id === job.id)) start(job);
    });
  };
  /** The timer of each shard's commands, at the first that is due; null while they are sent. */
  const sends = new Map<string, { at: number; timer: ReturnType<typeof setTimeout> } | null>();
  /** Why commands could not be sent at all: the app's Better Auth did not start. */
  let unsent: { error: unknown } | undefined;
  /** As the alarm of a shard after each of its transactions: its commands are sent when they are due. */
  const armCommands = (shard: string) => {
    const old = sends.get(shard);
    if (closed || !auth || old === null) return;
    const at = auth.commandsAt(shard);
    if (at === (old?.at ?? null)) return;
    if (old) {
      clearTimeout(old.timer);
      timers.delete(old.timer);
      sends.delete(shard);
    }
    if (at === null) return;
    const send = () => {
      sends.set(shard, null);
      unsynced = true;
      runs(`the commands of ctx.authCommands in ${shard}`);
      track(
        auth!
          .send(shard)
          .catch((error: unknown) => {
            if (closed) return;
            unsent = { error };
            console.error(`The commands of ctx.authCommands in ${shard} could not be sent`, error);
          })
          .then(() => {
            sends.delete(shard);
            armCommands(shard);
          }),
      );
    };
    sends.set(shard, { at, timer: later(at, send) });
  };
  /** `onShard` of `@freecorps/ember-auth`, in a callback of the app's Better Auth: as the runtime's outside.ts. */
  const outcomes = new Map<string, Promise<unknown>>();
  const outsideCall = async (c: { shard: string; kind: "query" | "mutation"; ref: Ref<"query" | "mutation">; args: unknown; key?: string }): Promise<unknown> => {
    const { key } = c;
    if (typeof c.shard !== "string" || !SHARD_NAME.test(c.shard)) throw new EmberError("bad_shard", `Invalid shard ${JSON.stringify(c.shard)} (expected <kind>:<key>)`);
    if (key !== undefined && (c.kind !== "mutation" || typeof key !== "string" || !key || key.length > 512)) throw new EmberError("ValidationError", "key: only a mutation takes one, a string of 1 to 512 characters");
    const run = () => (base as EmberTest & HeldRunner)[CALL_APP](c.kind, c.ref, c.args, c.shard);
    if (key === undefined) return run();
    const of = JSON.stringify([c.shard, getFunctionName(c.ref), key]);
    let answer = outcomes.get(of);
    if (!answer) {
      outcomes.set(of, (answer = run()));
      // One that threw did nothing, and runs again.
      answer.catch(() => outcomes.delete(of));
    }
    return structuredClone(await answer);
  };
  /** The shards with a transaction, when no Auth is there to send their commands to. */
  const written = new Set<string>();
  /** Throws when commands are left that this test cannot apply. */
  const checkCommands = () => {
    if (closed) return;
    const failed = unsent;
    unsent = undefined;
    auth?.check();
    if (failed) throw failed.error;
    for (const shard of written) {
      const { driver } = (base as EmberTest & HeldRunner)[SHARD](shard);
      const table = "_ember_auth_commands";
      if (!driver.exec("SELECT 1 FROM sqlite_master WHERE name = ?", table).rows.length || !driver.exec(`SELECT 1 FROM "${table}" LIMIT 1`).rows.length) continue;
      throw new Error(`Commands of ctx.authCommands wait in ${shard}, and ${needsAuth}`);
    }
  };
  const registered: RegisteredComponent[] = [];
  let installed: string[] = [];
  let auth: AuthOfTest | undefined;
  let loading: Promise<EmberTest> | undefined;
  /** At the first call, so that `register(t)` comes before it. */
  const load = () => (loading ??= (async () => {
    const paths = modulePaths(Object.keys(modules ?? {}));
    const loaded: Record<string, object> = {};
    let http: HttpRouter | undefined;
    let app = opts.app;
    const [authPath, authModule] = Object.entries(modules ?? {}).find(([key]) => paths.get(key) === "auth.config") ?? [];
    const authConfig = authPath === undefined ? undefined : { path: authPath, load: async () => (typeof authModule === "function" ? (authModule as () => Promise<unknown>)() : authModule) };
    // Before the app's modules, which may import it: what is still to write in it (`todo()`) throws in any other reading.
    const config = authConfig && (await authOpener(registered)?.load(authConfig.load));
    for (const [key, m] of Object.entries(modules ?? {})) {
      const name = paths.get(key)!;
      const config = name === "ember.config" && !app;
      if (SKIP.test(name) && !config) continue;
      const mod = (typeof m === "function" ? await (m as () => Promise<unknown>)() : m) as Record<string, unknown>;
      if (config) {
        if (!isAppDefinition(mod.default)) throw new Error(`convexTest: ${key} has no defineApp(...) as its default export`);
        app = mod.default;
        continue;
      }
      if (name === "http") {
        http = mod.default as HttpRouter | undefined;
        continue;
      }
      loaded[name] = mod;
    }
    const all = await withRegistered(app, registered);
    app = all.app;
    installed = app?.components.map((c) => c.name) ?? [];
    const triggers = opts.triggers ?? (exported(loaded.triggers, "default") as TriggersDefinition | undefined);
    let replicas = opts.replicas ?? [];
    if (all.auth) {
      if (!authConfig) throw new Error(`t.registerComponent(${JSON.stringify(all.auth.name)}): Better Auth has the tables and the plugins of the app's ember/auth.config.ts, which is not among convexTest's modules`);
      // The test's own object, seen as it is at each read.
      const callable = new Proxy(opts.env ?? {}, { get: (env, k) => (k === OUTSIDE_CALL ? outsideCall : Reflect.get(env, k)) });
      const opened = await all.auth.open({ config, env: callable, now: wallClock, shards: opts.authShards });
      const profileSync = !!exported(loaded.users, "sync");
      auth = new AuthOfTest(all.auth.name, opened, () => base as EmberTest & HeldRunner, track, () => ({ triggers, profileSync }));
      replicas = [...replicas, ...opened.replicas.filter((r) => !replicas.some((x) => x.name === r.name))];
    }
    else if (opts.authShards !== undefined) throw new Error('convexTest: authShards is how many Auth shards the test\'s Better Auth has, and it has none: import { register } from "@freecorps/ember-auth/test"; register(t)');
    const appShards = auth ? undefined : await shardsOf(authConfig, opts.env ?? {});
    const host: AuthHost = auth
      ? { shards: () => auth!.shards, committed: armCommands, admin: (shard, run) => auth!.admin(shard, run) }
      : {
          // Without them a command that production refuses would be taken.
          shards: () => {
            if (typeof appShards === "number") return appShards;
            throw new EmberError("InvalidFunction", `ctx.authCommands: ${appShards}, whose ember.shards says what a command may be named by. ${needsAuth}`);
          },
          committed: (shard) => void written.add(shard),
          admin: () => {
            throw new Error(`ctx.authAdmin: ${needsAuth}`);
          },
        };
    const warned = new Set<keyof FileRules>();
    // As Convex, unless the app says otherwise. An app that says nothing has the other in production.
    const fileRules: FileRulesDefault = {
      fileIds: "unique",
      unreferenced: "keep",
      deleteInUse: "allow",
      signer: convexSigner,
      told: (rule) => {
        if (!warned.has(rule)) console.warn(FILE_RULE_WARNINGS[rule]);
        warned.add(rule);
      },
    };
    base = emberTest({
      ...{ [AUTH_HOST]: host, [FILE_RULES]: fileRules, [ENV_OPEN]: true, [CTX_CALLS]: calls },
      schema,
      modules: loaded,
      clock: wallClock,
      ...(http ? { http } : {}),
      ...(opts.defaultShard ? { defaultShard: opts.defaultShard } : {}),
      ...(opts.env ? { env: opts.env } : {}),
      ...(app ? { app } : {}),
      ...(opts.triggers ? { triggers: opts.triggers } : {}),
      ...(replicas.length ? { replicas } : {}),
      ...(ownLimits ? { limits: limitsOfTest(ownLimits, app?.limits, opts.limits) } : opts.limits ? { limits: opts.limits } : {}),
      onSchedule: arm,
    });
    if (closed) close();
    return base;
  })());

  /** A call into a component that the test has not installed says how to, and a copied table of Better Auth's why it is not there. */
  const explained = (e: unknown): unknown => {
    if (auth && e instanceof Error) auth.explain(e);
    const [, name] = (e instanceof Error && (e as { code?: unknown }).code === "FunctionNotFound" && /^Function @([^/]+)\//.exec(e.message)) || [];
    if (name && name === auth?.name) {
      (e as Error).message += ". In a test only the test's own code calls the Better Auth component (t.run, a function given to t.mutation, t.query or t.action): on Ember it is no component of the app, whose functions have ctx.authCommands to write and ctx.authAdmin to read, and the auth:* tables in an organization's shard";
    } else if (name && !installed.includes(name)) {
      (e as Error).message += `. The component "${name}" is not installed in this test (${installed.length ? `installed: ${installed.join(", ")}` : "none is"}). A published one has a test entry: import { register } from "@freecorps/ember-<component>/test"; register(t) (Better Auth's: "@freecorps/ember-auth/test"). Another: t.registerComponent("${name}", schema, modules). Or have ember/ember.config.ts among convexTest's modules`;
    }
    return e;
  };
  const told = <A extends unknown[]>(f: (...a: A) => Promise<unknown>) => (...a: A) =>
    f(...a).then(
      (value) => {
        auth?.check();
        return value;
      },
      (e: unknown) => {
        auth?.check();
        throw asConvexError(explained(e));
      },
    );

  const finishInProgress = async () => {
    while (inProgress.size) await Promise.all([...inProgress]);
  };
  /** Starts the delivery of the rows of `.due()` indexes whose time has come. False: there is none. */
  const startDue = (t: EmberTest): boolean => {
    if (closed || !(t as EmberTest & HeldRunner)[DUE].waits()) return false;
    unsynced = true;
    runs("the delivery of .due() rows");
    track(t.due.run());
    return true;
  };

  const make = (identity: Identity | null, session?: Identity | null): TestConvex => {
    const as = async (what: string) => {
      const t = await load();
      if (!identity) return t;
      if (auth) await (t as EmberTest & HeldRunner)[HELD_WAIT](what);
      const full = (i: Identity) => (auth ? auth.identity(i) : i);
      return t.withIdentity(await full(identity), { session: session && (await full(session)) });
    };
    /** `t.query`, `t.mutation`, `t.action`: of a function of the app, or of one written in the call. */
    const call = (type: "query" | "mutation" | "action") =>
      told(async (ref: Ref<typeof type> | InlineFn, ...rest: [unknown?, Options?]) => {
        if (typeof ref === "function" && type !== "action") return held(type, ref, rest[1], rest[0]);
        const t = (await as(`t.${type}`)) as EmberTest & HeldRunner;
        if (typeof ref === "function") {
          const fn = ref as (ctx: unknown, args: unknown) => unknown;
          return t[RUN_ACTION]((ctx, args) => fn(auth ? auth.ctx(ctx, authCall) : ctx, args), rest[0], rest[1]);
        }
        if (type !== "action" && auth?.functionOf(ref) !== undefined) return authCall(type, ref, rest[0]);
        if (!modules) throw new Error(`t.${type}: convexTest was given no modules. Convex's finds the convex/ folder by itself, Ember's does not: convexTest(schema, import.meta.glob("../ember/**/*.ts"))`);
        return (t[type] as (...a: unknown[]) => Promise<unknown>)(ref, ...rest);
      }) as never;
    const held = told(async (kind: HeldKind, given: InlineFn, o?: Options, args: unknown = {}) => {
      const t = (await as(`t.${kind}`)) as EmberTest & HeldRunner;
      const fn = given as (ctx: unknown, args: unknown) => unknown;
      return auth ? t[RUN_HELD](kind, (ctx, a) => fn(auth!.ctx(ctx), a), args, { ...o, end: auth.end }) : t[RUN_HELD](kind, given, args, o);
    });
    /** A call of the Better Auth component outside a transaction: in one of its own. */
    const authCall = (kind: "query" | "mutation", ref: unknown, args: unknown) => {
      type Calls = { runQuery(ref: unknown, args: unknown): unknown; runMutation(ref: unknown, args: unknown): unknown };
      return held("run", (ctx: Calls) => (kind === "query" ? ctx.runQuery(ref, args) : ctx.runMutation(ref, args)));
    };
    return {
      query: call("query"),
      mutation: call("mutation"),
      action: call("action"),
      run: ((fn: InlineFn, o?: Options) => held("run", fn, o)) as never,
      registerComponent: <Api>(name: string, schema: AnySchema, modules: ConvexTestModules) => {
        checkRegistration(name, schema, modules);
        if (loading) throw new Error(`t.registerComponent(${JSON.stringify(name)}): after the first call of t, whose tables were made then. Register components right after convexTest(...)`);
        registered.push({ name, schema, modules });
        return anyComponents[name] as Api;
      },
      withIdentity: (i, { session: said } = {}) => {
        const id = toIdentity(i);
        return make(id, said && toIdentity({ subject: id.subject, issuer: id.issuer!, ...said }));
      },
      fetch: told(async (path: string, init?: RequestInit) => (await as("t.fetch")).fetch(path, init)) as never,
      finishInProgressScheduledFunctions: async () => {
        const t = await load();
        await finishInProgress();
        while (startDue(t)) await finishInProgress();
        checkCommands();
      },
      finishAllScheduledFunctions: async (advanceTimers, maxIterations = 100) => {
        const t = await load();
        unsynced = true;
        // (`ctx.authAdmin` and the commands follow the timers of the app's hooks: `test-limits.ts` of ember-auth.)
        const set = () => (globalThis.setTimeout as unknown as { [k: symbol]: unknown })[Symbol.for("ember.testing.timers")] ?? globalThis.setTimeout;
        const faked = set();
        const advance = () => {
          if (set() !== faked) throw new Error("finishAllScheduledFunctions: timers were restored or replaced while waiting for scheduled functions.");
          advanceTimers();
        };
        const before = new Map(ran);
        // Turns in a row in which nothing ran, since the clock moved last, and since a command waits.
        let idle = 0;
        let waited = 0;
        let clock = Date.now();
        // What had run at the last round.
        let had = total();
        for (let rounds = 0; rounds < maxIterations; ) {
          checkCommands();
          advance();
          const round = inProgress.size > 0;
          if (!round && unsynced) {
            // What was written in `.replicated()` tables reaches the other shards, whose triggers may schedule more. No round.
            unsynced = false;
            track(t.syncReplicas());
          }
          // (After them: a trigger may have written a row that is due.)
          if (!inProgress.size) startDue(t);
          if (!inProgress.size) {
            // A timer from before the timers were faked fires by itself, within a few turns when it is due.
            if (!timers.size) return;
            // A command that is tried again is not given up while the clock moves towards it, nor without a word.
            const waits = [...sends].find(([, send]) => send);
            if (!waits || Date.now() === clock) idle++;
            if (waits) waited++;
            clock = Date.now();
            if (idle > MAX_IDLE_TURNS || waited > MAX_COMMAND_TURNS) {
              if (!waits) return;
              throw new Error(`finishAllScheduledFunctions: a command of ctx.authCommands in ${waits[0]} waits until ${new Date(waits[1]!.at).toISOString()}, and in ${waited - 1} turns advanceTimers did not move the test's clock there (it is ${new Date(clock).toISOString()}): vi.runAllTimers does`);
            }
            await new Promise((r) => realSetTimeout(r, 0));
            // Under real timers a function may start in that turn, and be over: a round too.
            if (total() > had && !inProgress.size) {
              rounds++;
              had = total();
              idle = waited = 0;
            }
            continue;
          }
          idle = waited = 0;
          // The one that runs may wait for a timer of its own.
          let pump: ReturnType<typeof setTimeout> | undefined;
          try {
            await new Promise<void>((resolve, reject) => {
              const turn = () => {
                try {
                  if (calls.isIdle()) advance();
                  pump = realSetTimeout(turn, 0);
                } catch (e) {
                  reject(e as Error);
                }
              };
              void finishInProgress().then(resolve, reject);
              turn();
            });
          } finally {
            realClearTimeout(pump);
          }
          // (Also one that started while the shards were given their rows.)
          if (round || total() > had) rounds++;
          had = total();
        }
        const due = (at: number) => `(due ${new Date(at).toISOString()})`;
        const pending = [...t.scheduled().map((j) => `${j.fn} ${due(j.runAt)}`), ...[...sends].flatMap(([shard, send]) => (send ? [`the commands of ctx.authCommands in ${shard} ${due(send.at)}`] : []))];
        const counts = [...ran].map(([what, n]) => [what, n - (before.get(what) ?? 0)] as const).filter(([, n]) => n > 0).sort((a, b) => b[1] - a[1]);
        throw new Error(
          `finishAllScheduledFunctions: ${pending.length ? "scheduled functions still pending" : "nothing is pending any more"} after ${maxIterations} rounds, and there have to be fewer than maxIterations (${maxIterations}).` +
            (pending.length ? ` Pending: ${some(pending)}. A job that always reschedules itself has no end.` : "") +
            ` Ran meanwhile: ${some(counts.map(([what, n]) => `${what} ${n} time${n > 1 ? "s" : ""}`)) || "no scheduled function"}. It is now ${new Date(Date.now()).toISOString()}`,
        );
      },
      ember: load,
      close,
      withRequestMetadata: () => unsupported("t.withRequestMetadata", "a function on Ember does not see the request (no ctx.meta.getRequestMetadata). Pass what it needs as an argument, or read the headers in an HTTP action: t.fetch(path, { headers })"),
      jwks: () => unsupported("t.jwks", "Ember has no ctx.auth.signJwt, whose keys these are"),
      [Symbol.dispose]: close,
      async [Symbol.asyncDispose]() {
        // A harness closed while its modules still load closes once they are.
        await loading?.catch(() => undefined);
        await finishInProgress();
        close();
      },
    };
  };
  return make(null);
}
