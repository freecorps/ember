// Components (PLAN §12, contracts.md "Components"): packaged features with their own tables, functions, config,
// scheduled jobs and HTTP routes, installed by an app with `defineApp().use(component, { name?, config? })`.
//
// Ember composes an app and its components into ONE schema and ONE function map before the engine sees them:
// - a component installed as `rl` owns physical tables `rl$<table>` (nested: `email$rl$<table>`), ids
//   `rl$<prefix>_<ULID>`; v.id() shapes inside its documents are rewritten to the physical names;
// - its functions are named `@rl/<module>:<fn>` (nested: `@email/@rl/<module>:<fn>`).
// So migrations, staged indexes, the shard catalog, reactivity and the scheduler work unchanged: a component's
// tables live in every shard, next to the app's, and a call runs in the caller's shard and transaction.
//
// Isolation is enforced by scopes (the leading `@x/` segments of a function name): `ctx.db` of a function only
// sees its scope's tables (by their logical names), references resolve relative to the caller's scope, and the
// parent may only call the public functions of its direct children. Clients never reach component functions.

import { toJSONValue, v, validate, type GenericValidator, type Infer, type ObjectShape, type ObjectType, type PropertyValidators, type Shape, type Validator, type Visibility } from "@freecorps/ember-values";
import { EmberError, type FunctionErrorHandler } from "./errors.ts";
import { isRuntimeFunction, runtimeFunctionError } from "./runtime-names.ts";
import { checkLimits, type Limits } from "./limits.ts";
import { idPrefix } from "./ids.ts";
import {
  flattenFunctions,
  getFunctionName,
  IS_FUNCTION,
  type AnyFunctionReference,
  type AnyRegisteredFunction,
  type ApiFromModules,
  type FilterApi,
  type FunctionReference,
  type FunctionType,
  type RegisteredHttpAction,
} from "./functions.ts";
import type { IndexKind } from "./indexKinds.ts";
import { canonicalJson, manifestHash, SchemaDefinition, type SchemaManifest, type TableManifest } from "./schema.ts";
import { assertNotReserved, mountPath, type HttpRouter, type HttpRoute } from "./http.ts";
import { cronFunctionName, cronList, type CronDef, type CronsExport } from "./crons.ts";
import { rewriteComponentDue } from "./due.ts";
import { checkGlobalIndexes, rewriteComponentGlobal } from "./global-index.ts";
import type { ActionCtx } from "./functions.ts";
import type { DeleteInUse, FileIds, KnownUploads, UnreferencedFiles } from "./files.ts";
import { checkChannels, type ChannelsConfig } from "./channels.ts";
import type { AdmitShard } from "./admit-shard.ts";
import { appOrigins, type AppOrigins, type OriginsInput } from "./origins.ts";
import { checkProjections, type ProjectionDefinition } from "./projection.ts";
import { checkDashboardShape, mountDashboard, prefixDashboard, resolveDashboard, type DashboardManifest, type DashboardSpec, type DashboardSpecInput } from "./dashboard.ts";

/** Separator of physical table names: `<component>$<table>`. Never valid in an app table name. */
export const TABLE_SEP = "$";
const NAME = /^[A-Za-z][A-Za-z0-9_]{0,39}$/;
const QUEUE_NAME = /^[a-z][a-z0-9-]{0,19}$/;
const BINDING_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/;
export const IS_COMPONENT = Symbol.for("ember.component");
export const IS_APP = Symbol.for("ember.app");

// ------------------------------------------------------------------------------------------------ definitions

export interface InstallOptions<Config> {
  /** Install name (default: the component's name). Becomes the table namespace and the `components.<name>` key. */
  name?: string;
  /** Validated against the component's `config` validator; available as `ctx.component.config`. */
  config?: Config;
  /** Where the component's HTTP routes are mounted (default `/<name>`). */
  httpPrefix?: string;
}

export interface Installed {
  readonly name: string;
  readonly component: AnyComponentDefinition;
  /** (In place of a function reference it has a text that names no function, `UNRESOLVED`, until `composeApp` knows whose it is: `references`.) */
  readonly config: unknown;
  readonly references: readonly ConfigReference[];
  readonly httpPrefix: string;
}

/** A function reference that an install's config was given: where, and the name it was written with. */
export interface ConfigReference {
  readonly at: ReadonlyArray<string | number>;
  readonly name: string;
}

/**
 * A function that a component is given in its config (`hooks: { onInbound: internal.support.onInbound }`):
 *
 * - a reference is a function of whoever writes that config: the app, or the component that installs this one
 *   (`defineComponent({ ... }).use(email, { config })`), or of a direct child of it (`components.<name>`, public ones only).
 *   Composing the app fails when there is none of that name;
 * - a string stays what it was: a handle (`createFunctionHandle(...)`, `"&module:function"`) names the app's function.
 *
 * The component always gets a string: the handle.
 */
export type ConfigFunction<Type extends FunctionType = FunctionType> = string | FunctionReference<Type>;
/** On the shape of a `configFunction(type)`, not enumerable: the type. (Registered: the component may have another copy of this package.) */
const ASKED = Symbol.for("ember.configFunction");
/**
 * The validator of a `ConfigFunction`, for a component's `config`. With a type, composing the app fails when the function
 * named there is of another: `configFunction("mutation")`.
 */
export function configFunction<Type extends FunctionType = FunctionType>(type?: Type): Validator<ConfigFunction<Type>, "required"> {
  const f = v.string();
  if (type !== undefined) Object.defineProperty(f.shape, ASKED, { value: type });
  return f as unknown as Validator<ConfigFunction<Type>, "required">;
}
/** The types that a config's validator asks for the functions in it, each with where that function is named. */
function functionsAsked(shape: Shape, x: unknown, at: ReadonlyArray<string | number> = []): Array<{ at: ReadonlyArray<string | number>; value: string; types: FunctionType[] }> {
  if (shape.kind === "union") {
    const members = shape.members.filter((m) => validate(m, x, {}).ok);
    if (typeof x !== "string") return members[0] ? functionsAsked(members[0], x, at) : [];
    // (A text that another member takes as it is may be no function.)
    const each = members.map((m) => functionsAsked(m, x, at));
    return each.length && each.every((e) => e.length) ? [{ at, value: x, types: each.flatMap((e) => e[0]!.types) }] : [];
  }
  if (typeof x === "string") {
    const type = (shape as { [ASKED]?: FunctionType })[ASKED];
    return type ? [{ at, value: x, types: [type] }] : [];
  }
  if (x === null || typeof x !== "object") return [];
  if (shape.kind === "array") return (x as unknown[]).flatMap((y, i) => functionsAsked(shape.item, y, [...at, i]));
  if (shape.kind !== "object" && shape.kind !== "record") return [];
  return Object.entries(x).flatMap(([k, y]) => {
    const inner = shape.kind === "record" ? shape.value : shape.fields[k]?.shape;
    return inner ? functionsAsked(inner, y, [...at, k]) : [];
  });
}

/** A Cloudflare binding a component needs (provisioned by `ember deploy`); see contracts.md. */
export type ComponentBinding =
  | { type: "ratelimit"; name: string; limit: number; period: 10 | 60 }
  /** Email Service / Email Routing `send_email` binding (optionally restricted to senders or destinations). */
  | { type: "send_email"; name: string; destination_address?: string; allowed_destination_addresses?: string[]; allowed_sender_addresses?: string[] }
  /** Workers AI (only `EMBER_AI`, shared with the embeddings of `vectorIndex`; asked for by the agent component). */
  | { type: "ai"; name: "EMBER_AI" }
  /** A Workers Analytics Engine dataset (`env.<name>.writeDataPoint`; asked for by the analytics component). */
  | { type: "analytics_engine"; name: string; dataset: string };

/** A Queue message as a component's consumer sees it (the Workers `Message`). */
export interface ComponentQueueMessage<Body = unknown> {
  readonly id: string;
  readonly timestamp: Date;
  readonly body: Body;
  readonly attempts: number;
  ack(): void;
  retry(options?: { delaySeconds?: number }): void;
}
export interface ComponentQueueBatch<Body = unknown> {
  /** The queue's name (`ember-<project>-<env>-<install>-<name>`). */
  readonly queue: string;
  readonly messages: readonly ComponentQueueMessage<Body>[];
  ackAll(): void;
  retryAll(options?: { delaySeconds?: number }): void;
}

/**
 * A Queue a component owns (contracts.md "Components", hooks): `ember deploy` creates
 * `ember-<project>-<env>-<install>-<name>`, binds it as a producer (`binding`) and makes the Worker its consumer;
 * the Worker hands each batch of that queue to `handler`, which runs like an action in the component's scope.
 * A handler that throws retries the whole batch (messages it already acked/retried keep that outcome).
 */
export interface ComponentQueueDef<Config = any> {
  /** Producer binding name (default `EMBER_Q_<INSTALL>_<NAME>`, uppercased). */
  binding?: string;
  /** Shard the handler's ActionCtx targets (default "global:main"). */
  shard?: string | ((config: Config) => string);
  /** Consumer settings for the deploy (Cloudflare defaults otherwise). */
  consumer?: { maxBatchSize?: number; maxBatchTimeoutSeconds?: number; maxRetries?: number; retryDelaySeconds?: number };
  handler: (ctx: ActionCtx & { component: { name: string; config: Config } }, batch: ComponentQueueBatch) => Promise<void>;
}

/** The inbound message the Worker's `email()` handler received (Workers `ForwardableEmailMessage`). */
export interface InboundEmailMessage {
  readonly from: string;
  readonly to: string;
  readonly headers: Headers;
  readonly raw: ReadableStream<Uint8Array>;
  readonly rawSize: number;
  setReject(reason: string): void;
  forward(rcptTo: string, headers?: Headers): Promise<unknown>;
  reply(message: unknown): Promise<unknown>;
}

/**
 * A component's hook on the Worker's `email()` handler (Email Routing). Components with a hook are tried in install
 * order; the first whose `match(to, config)` is true (no `match` = everything) gets the message. No match: the
 * message is rejected ("no route").
 */
export interface ComponentEmailDef<Config = any> {
  match?: (to: string, config: Config) => boolean;
  /** Shard the handler's ActionCtx targets (default "global:main"). */
  shard?: string | ((config: Config) => string);
  handler: (ctx: ActionCtx & { component: { name: string; config: Config } }, message: InboundEmailMessage) => Promise<void>;
}

export interface ComponentDefinition<
  Name extends string = string,
  Modules extends Record<string, object> = Record<string, object>,
  Config = unknown,
  Children extends Record<string, AnyComponentDefinition> = {},
> {
  readonly [IS_COMPONENT]: true;
  readonly name: Name;
  readonly schema: SchemaDefinition<any, any> | undefined;
  /** `{ "<module>": { fn } }`, the same shape as an app's modules. */
  readonly functions: Modules;
  readonly config: GenericValidator | undefined;
  readonly http: HttpRouter | undefined;
  /** Bindings the component wants for an install config (e.g. a Rate Limiting binding). */
  readonly bindings: ((config: Config, installName: string) => ComponentBinding[]) | undefined;
  /** Crons the component declares for an install config (function references relative to its scope). */
  readonly crons: ((config: Config, installName: string) => CronsExport) | undefined;
  /** Queues the component owns and consumes. */
  readonly queues: Readonly<Record<string, ComponentQueueDef<Config>>> | undefined;
  /** Hook on the Worker's `email()` handler. */
  readonly email: ComponentEmailDef<Config> | undefined;
  /** Indexes of `schema` an install leaves out for its config (`DefineComponentOptions.omitIndexes`). */
  readonly omitIndexes: ((config: Config, installName: string) => string[]) | undefined;
  /** Its internal mutation that hears of its failed jobs (`DefineComponentOptions.jobFailed`), by its local name. */
  readonly jobFailed: string | undefined;
  /** Its dashboard screens (`DefineComponentOptions.dashboard`), checked, with function names local to it. */
  readonly dashboard: DashboardSpec | undefined;
  /** The shard a `scope: "global"` screen runs on for an install config (`DefineComponentOptions.dashboardShard`). */
  readonly dashboardShard: string | ((config: Config) => string) | undefined;
  readonly children: readonly Installed[];
  /** Installs a child component (nested: its tables are `<this>$<child>$<table>`). */
  use<C extends AnyComponentDefinition, const N extends string = C["name"]>(
    child: C,
    opts?: InstallOptions<ConfigOf<C>> & { name?: N },
  ): ComponentDefinition<Name, Modules, Config, Children & Record<N, C>>;
  /** Phantom. */
  readonly __children?: Children;
}
export type AnyComponentDefinition = ComponentDefinition<string, any, any, any>;
export type ConfigOf<C> = C extends ComponentDefinition<any, any, infer Cfg, any> ? Cfg : never;

export interface DefineComponentOptions<Name extends string, Modules extends Record<string, object>, CV extends GenericValidator | undefined> {
  name: Name;
  schema?: SchemaDefinition<any, any>;
  /** Function modules: `{ lib: { limit, reset } }` (or a flat `{ "lib:limit": fn }`). */
  functions: Modules;
  /** Validator of the install-time config (`app.use(c, { config })`). */
  config?: CV;
  http?: HttpRouter;
  bindings?: (config: CV extends GenericValidator ? Infer<CV> : undefined, installName: string) => ComponentBinding[];
  /**
   * Crons for an install (`cronJobs({ shard })...` or `CronDef[]`): `fn` is relative to the component ("lib:tick").
   * Cron names are prefixed with the install path (`@<install>/<name>`).
   */
  crons?: (config: CV extends GenericValidator ? Infer<CV> : undefined, installName: string) => CronsExport;
  /** Queues the component owns (`ComponentQueueDef`): names are `[a-z][a-z0-9-]*`. */
  queues?: Record<string, ComponentQueueDef<CV extends GenericValidator ? Infer<CV> : undefined>>;
  /** Hook on the Worker's `email()` handler (`ComponentEmailDef`). */
  email?: ComponentEmailDef<CV extends GenericValidator ? Infer<CV> : undefined>;
  /**
   * Indexes of `schema` an install does not create, for its config: `"<table>.<index>"` of an optional feature the
   * install does not use (the agent's full-text search), so its writes cost nothing there. The component's code must
   * not read them for that config (a query on one fails: the index does not exist). Turning one on later is an index
   * change like any other (a staged backfill).
   */
  omitIndexes?: (config: CV extends GenericValidator ? Infer<CV> : undefined, installName: string) => string[];
  /**
   * An internal mutation of this component (`"lib:jobFailed"`, args `jobFailedArgs`) told when a scheduled job of one of
   * the component's own functions fails for good: its attempts are used up, by errors or by kills (`JobKilled`). The
   * transaction that fails the job schedules it, so it is never lost, and it runs at least once, as a job of its own. When
   * that job fails too, nobody is told. Nothing is written for a job that ends well.
   */
  jobFailed?: string;
  /**
   * Screens the Ember Dashboard shows for each install (contracts.md "Declarative screens"): plain data naming this
   * component's own functions by reference (`functions.lib.stats`). Checked here: refs that exist, the right kind of
   * function, args that fit its validators.
   */
  dashboard?: DashboardSpecInput;
  /**
   * With `dashboard.scope: "global"`: the shard the screens run on for an install (default `global:main`), for a
   * component whose config picks the shard of its tables (`config.shard`), so every screen reads and writes there.
   */
  dashboardShard?: string | ((config: CV extends GenericValidator ? Infer<CV> : undefined) => string);
}

function checkName(what: string, name: string) {
  if (typeof name !== "string" || !NAME.test(name) || name.includes("__")) {
    throw new Error(`${what} ${JSON.stringify(name)}: use [A-Za-z][A-Za-z0-9_]* (max 40, no "__")`);
  }
}

function makeComponent(def: Omit<AnyComponentDefinition, typeof IS_COMPONENT | "use" | "__children">): AnyComponentDefinition {
  const self: AnyComponentDefinition = Object.freeze({
    [IS_COMPONENT]: true as const,
    ...def,
    use(child: AnyComponentDefinition, opts: InstallOptions<unknown> = {}) {
      return makeComponent({ ...def, children: [...def.children, install(child, opts, def.children)] });
    },
  });
  return self;
}

export function defineComponent<const Name extends string, Modules extends Record<string, object>, CV extends GenericValidator | undefined = undefined>(
  def: DefineComponentOptions<Name, Modules, CV>,
): ComponentDefinition<Name, Modules, CV extends GenericValidator ? Infer<CV> : undefined, {}> {
  checkName("Component name", def.name);
  if (def.schema && !(def.schema instanceof SchemaDefinition)) throw new Error(`Component ${def.name}: schema must be a defineSchema() result`);
  if (def.schema?.privateSql) {
    throw new Error(`Component ${def.name}: components cannot declare privateSql (ctx.sql is the app's own; keep component state in its tables)`);
  }
  if (def.schema && Object.keys(def.schema.manifest.shards).length) {
    throw new Error(`Component ${def.name}: components cannot declare shards (their tables live in the caller's shard)`);
  }
  if (def.schema) {
    for (const [t, m] of Object.entries(def.schema.manifest.tables)) {
      if (m.shard) throw new Error(`Component ${def.name}: table ${t} cannot use .shard() (component tables live in the caller's shard)`);
    }
  }
  for (const [q, d] of Object.entries(def.queues ?? {})) {
    if (!QUEUE_NAME.test(q)) throw new Error(`Component ${def.name}: queue name ${JSON.stringify(q)}: use [a-z][a-z0-9-]* (max 20)`);
    if (typeof d?.handler !== "function") throw new Error(`Component ${def.name}: queue ${q} needs a handler`);
    if (d.binding !== undefined && !BINDING_NAME.test(d.binding)) throw new Error(`Component ${def.name}: queue ${q}: invalid binding name ${d.binding}`);
  }
  if (def.email && typeof def.email.handler !== "function") throw new Error(`Component ${def.name}: email needs a handler`);
  if (def.jobFailed !== undefined) {
    const f = flattenFunctions(def.functions ?? {}).get(def.jobFailed);
    if (f?.type !== "mutation" || f.visibility !== "internal") throw new Error(`Component ${def.name}: jobFailed must name one of its internal mutations (got ${JSON.stringify(def.jobFailed)})`);
  }
  const dashboard = def.dashboard === undefined ? undefined : resolveDashboard(def.dashboard, flattenFunctions(def.functions ?? {}), `Component ${def.name}`, "component", def.http?.routes ?? []);
  if (def.dashboardShard !== undefined && dashboard?.scope !== "global") throw new Error(`Component ${def.name}: dashboardShard needs a dashboard with scope "global"`);
  return makeComponent({
    name: def.name,
    schema: def.schema,
    functions: def.functions ?? {},
    config: def.config,
    http: def.http,
    bindings: def.bindings as AnyComponentDefinition["bindings"],
    crons: def.crons as AnyComponentDefinition["crons"],
    queues: def.queues as AnyComponentDefinition["queues"],
    email: def.email as AnyComponentDefinition["email"],
    omitIndexes: def.omitIndexes as AnyComponentDefinition["omitIndexes"],
    jobFailed: def.jobFailed,
    dashboard,
    dashboardShard: def.dashboardShard as AnyComponentDefinition["dashboardShard"],
    children: [],
  }) as any;
}

function install(c: AnyComponentDefinition, opts: InstallOptions<unknown>, siblings: readonly Installed[]): Installed {
  if (!c || (c as any)[IS_COMPONENT] !== true) throw new Error("use(): expected a defineComponent() result");
  const name = opts.name ?? c.name;
  checkName("Component install name", name);
  if (siblings.some((s) => s.name === name)) throw new Error(`Component name ${name} is installed twice (pass { name } to install it again)`);
  const references: ConfigReference[] = [];
  const config = withoutReferences(opts.config, [], references, name);
  if (c.config && !(config === undefined && c.config.isOptional === "optional")) {
    const r = validate(c.config.shape, config, {});
    if (!r.ok) throw new Error(`Component ${name}: invalid config: ${r.path}: ${r.message}`);
  } else if (config !== undefined) throw new Error(`Component ${name} takes no config`);
  const httpPrefix = normalizePrefix(opts.httpPrefix ?? `/${name}`);
  return Object.freeze({ name, component: c, config, references: Object.freeze(references), httpPrefix });
}

/** A handle that finds nothing (no component has such a name): what an `ember-server` that does not know `references` runs into. */
const UNRESOLVED = "&@(unresolved reference: another version of ember-server composes this app)/";
/** The value with a text in place of each function reference in it, and these in `found`. Itself, when it has none. */
function withoutReferences(x: unknown, at: ReadonlyArray<string | number>, found: ConfigReference[], install: string): unknown {
  if (x === null || (typeof x !== "object" && typeof x !== "function")) return x;
  let name: unknown;
  try {
    name = (x as Record<symbol, unknown>)[FUNCTION_NAME_SYMBOL];
  } catch (e) {
    // (`internal.support`: a module, not a function of it.)
    throw new Error(`Component ${install}: ${fieldOf(at)}: ${(e as Error).message}`);
  }
  if (typeof name === "string") {
    found.push({ at, name });
    return name.startsWith("&") ? name : `${UNRESOLVED}${name}`;
  }
  if (Array.isArray(x)) {
    const out = x.map((y, i) => withoutReferences(y, [...at, i], found, install));
    return out.some((y, i) => y !== x[i]) ? out : x;
  }
  const proto: unknown = Object.getPrototypeOf(x);
  if (proto !== Object.prototype && proto !== null) return x;
  const changed = Object.entries(x).flatMap(([k, y]) => {
    const z = withoutReferences(y, [...at, k], found, install);
    return z === y ? [] : [[k, z] as const];
  });
  return changed.length ? { ...x, ...Object.fromEntries(changed) } : x;
}
const fieldOf = (at: ReadonlyArray<string | number>): string => at.reduce<string>((s, k) => (typeof k === "number" ? `${s}[${k}]` : `${s}.${k}`), "config");

const a = (type: string): string => `${/^[ah]/.test(type) ? "an" : "a"} ${type === "httpAction" ? "HTTP action" : type}`;

/** `x` with `value` at `at`; what is on the way there is copied, not changed. */
function withAt(x: unknown, [k, ...rest]: ReadonlyArray<string | number>, value: unknown): unknown {
  if (k === undefined) return value;
  if (Array.isArray(x)) return x.map((y, i) => (i === k ? withAt(y, rest, value) : y));
  return { ...(x as object), [k]: withAt((x as Record<string, unknown>)[k], rest, value) };
}

function normalizePrefix(p: string): string {
  if (typeof p !== "string" || !p.startsWith("/")) throw new Error(`httpPrefix must start with "/" (got ${JSON.stringify(p)})`);
  return p.replace(/\/+$/, "") || "/";
}

export interface AppDefinition<Components extends Record<string, AnyComponentDefinition> = {}, Env extends PropertyValidators = {}> {
  readonly [IS_APP]: true;
  readonly components: readonly Installed[];
  /** Declared env vars and secrets (`defineApp({ env })`): typed in `ctx.env`, checked when read. */
  readonly env: Env;
  /**
   * The declared vars queries and mutations may read through the module-level `env` of `./_generated/server`
   * (`defineApp({ publicEnv })`): non-secret configuration, part of their results. Empty by default.
   */
  readonly publicEnv: readonly string[];
  /** Project limits (`defineApp({ limits })`, PLAN §3): over `DEFAULT_LIMITS`, under `MAX_LIMITS`. */
  readonly limits: Readonly<Partial<Limits>>;
  /** Storage choices (`defineApp({ storage })`): `compactFormat` of the tables created from now on (contracts.md "Compact storage"), `fileIds` ("Files"). */
  readonly storage: Readonly<AppStorage>;
  /**
   * Ephemeral channels (`defineApp({ channels })`, contracts.md "Feature `ephemeral`"): name patterns sockets may join,
   * each with its synchronous `authorize` and optional `payload`/`state` validators. Broadcast in memory by the shard:
   * no row, no version.
   */
  readonly channels: Readonly<ChannelsConfig>;
  /** The app's projections (`defineProjection`, contracts.md "Projections"). */
  readonly projections: readonly ProjectionDefinition[];
  /** The app's own dashboard screens (`defineApp({ dashboard })`); its refs are resolved by `composeApp`. */
  readonly dashboard: DashboardSpecInput | undefined;
  /** `defineApp({ onError })`: told of every unhandled function error (off when not given). */
  readonly onError: FunctionErrorHandler | undefined;
  /** `defineApp({ origins })`: whose pages may read the functions' HTTP answers (absent when not given). */
  readonly origins?: AppOrigins;
  /** `defineApp({ admitShard })`: which shards a client may reach (absent when not given: any of a declared kind). */
  readonly admitShard?: AdmitShard;
  use<C extends AnyComponentDefinition, const N extends string = C["name"]>(
    component: C,
    opts?: InstallOptions<ConfigOf<C>> & { name?: N },
  ): AppDefinition<Components & Record<N, C>, Env>;
  /** Phantom. */
  readonly __components?: Components;
}

/** The typed `ctx.env` of an app: its declared vars (`defineApp({ env })`). */
export type EnvOf<A> = A extends AppDefinition<any, infer E> ? ObjectType<E> : {};

const ENV_NAME = /^[A-Z_][A-Z0-9_]*$/;

/** `defineApp({ storage })`. */
export interface AppStorage {
  /**
   * The compact format of the tables migrations create from now on (contracts.md "Compact storage"). Default 4;
   * 3 is the way back if format 4 shows a problem. Existing tables keep their format (all of them stay readable),
   * and neither 3 nor 4 skips a pending classic → compact conversion.
   */
  compactFormat?: 2 | 3 | 4;
  /**
   * What `ctx.storage.store` answers for bytes that the shard has already, and `generateUploadUrl({ sha256 })` of them.
   * "shared" (default): the id of the file that has them. "unique": a new id each time, as Convex does, with its own
   * `_creationTime` and content type. The bytes are stored once either way. `ember migrate convex` sets "unique". It may
   * be changed at any time: the files that are there keep their ids.
   */
  fileIds?: FileIds;
  /**
   * What becomes of a stored file that no `v.file()` field names (its id is in a `v.string()` or a `v.any()`, in another system, or
   * nowhere). "collect" (default): it is deleted 24 hours after it was stored, or after the last document that named it let it
   * go. "keep": it stays until `ctx.storage.delete(id)`, as in Convex. `ember migrate convex` sets "keep". It may be changed at
   * any time: what "keep" has kept past its 24 hours stays after a change to "collect" too.
   */
  unreferenced?: UnreferencedFiles;
  /**
   * What `ctx.storage.delete(id)` does with a file that a `v.file()` field names. "refuse" (default): it throws `FileInUse`. "allow": it
   * deletes the file, as in Convex: the documents keep the id, for which `getUrl`, `getMetadata` and `get` answer null from then on, and
   * a second delete throws `FileNotFound`. `ember migrate convex` sets "allow". Only with `fileIds: "unique"`, where nobody else has
   * got the id: an app that changes from "shared" has files whose id several owners may hold, and a delete takes such a file from each.
   */
  deleteInUse?: DeleteInUse;
  /**
   * What a client does whose upload says its SHA-256 (`generateUploadUrl({ sha256 })`) and whose bytes the shard has already. "send"
   * (default): it sends them all the same; they are stored once. "skip": the ticket says `exists: true`, and nothing is sent. That saves the
   * traffic, and it means that within a shard whoever knows the SHA-256 of a file gets the file: only for an app in which that is
   * no secret from anyone who may upload there.
   */
  knownUploads?: KnownUploads;
}

function checkStorage(storage: unknown): Readonly<AppStorage> {
  if (storage === undefined) return Object.freeze({});
  if (typeof storage !== "object" || storage === null || Array.isArray(storage)) throw new Error("defineApp: storage must be an object ({ compactFormat?: 2 | 3 | 4, fileIds?: \"shared\" | \"unique\", unreferenced?: \"collect\" | \"keep\", deleteInUse?: \"refuse\" | \"allow\", knownUploads?: \"send\" | \"skip\" })");
  for (const k of Object.keys(storage)) if (k !== "compactFormat" && k !== "fileIds" && k !== "unreferenced" && k !== "deleteInUse" && k !== "knownUploads") throw new Error(`defineApp: unknown storage option ${JSON.stringify(k)} (known: compactFormat, fileIds, unreferenced, deleteInUse, knownUploads)`);
  const { compactFormat: f, fileIds, unreferenced, deleteInUse, knownUploads } = storage as AppStorage;
  if (f !== undefined && f !== 2 && f !== 3 && f !== 4) throw new Error(`defineApp: storage.compactFormat must be 2, 3 or 4 (got ${JSON.stringify(f) ?? String(f)})`);
  if (fileIds !== undefined && fileIds !== "shared" && fileIds !== "unique") throw new Error(`defineApp: storage.fileIds must be "shared" or "unique" (got ${JSON.stringify(fileIds) ?? String(fileIds)})`);
  if (unreferenced !== undefined && unreferenced !== "collect" && unreferenced !== "keep") throw new Error(`defineApp: storage.unreferenced must be "collect" or "keep" (got ${JSON.stringify(unreferenced) ?? String(unreferenced)})`);
  if (deleteInUse !== undefined && deleteInUse !== "refuse" && deleteInUse !== "allow") throw new Error(`defineApp: storage.deleteInUse must be "refuse" or "allow" (got ${JSON.stringify(deleteInUse) ?? String(deleteInUse)})`);
  if (knownUploads !== undefined && knownUploads !== "send" && knownUploads !== "skip") throw new Error(`defineApp: storage.knownUploads must be "send" or "skip" (got ${JSON.stringify(knownUploads) ?? String(knownUploads)})`);
  if (deleteInUse === "allow" && fileIds !== "unique") throw new Error('defineApp: storage.deleteInUse "allow" needs storage.fileIds "unique": with "shared" (the default), whoever stores the same bytes gets the same id, and one delete would take the file from all of them');
  return Object.freeze({ ...(f === undefined ? {} : { compactFormat: f }), ...(fileIds === undefined ? {} : { fileIds }), ...(unreferenced === undefined ? {} : { unreferenced }), ...(deleteInUse === undefined ? {} : { deleteInUse }), ...(knownUploads === undefined ? {} : { knownUploads }) });
}

/**
 * `ember/ember.config.ts`: `export default defineApp({ env: { STRIPE_KEY: v.string() } }).use(rateLimit, { config })`.
 * Declared vars are typed in actions' `ctx.env` and in the module-level `env` of `./_generated/server`; reading one that
 * is missing (or invalid) throws `EnvMissing` with the `ember env set` to run, and `ember dev` warns when `.dev.vars`
 * lacks a required one. `publicEnv`: the declared vars queries and mutations may read (`EnvNotPublic` otherwise). `limits`: the project's per-transaction
 * limits (`DEFAULT_LIMITS` otherwise; each function may set its own), at most `MAX_LIMITS`. `storage.compactFormat`: 3 makes
 * migrations create format 3 compact tables from now on (the rollback lever for format 4; default 4); `storage.fileIds`:
 * "unique" gives each stored file an id of its own, also for bytes that are there (default "shared"); `storage.unreferenced`:
 * "keep" leaves a file that no `v.file()` names until it is deleted (default "collect": it goes after 24 h); `storage.deleteInUse`: "allow" lets `ctx.storage.delete` take a file
 * that documents name (default "refuse": `FileInUse`); `storage.knownUploads`: "skip" spares a client the upload of bytes that the
 * shard has, by their SHA-256 alone (default "send"). `channels`: the
 * ephemeral channels sockets may join (`{ "room:*": { authorize: (identity, { param, shard }) => boolean, payload?, state? } }`).
 * `onError`: called with each unhandled function error (`FunctionErrorReport`; not application errors, not refusals),
 * after the caller got its failure: an error tracker's hook (`sentryErrorReporter` of `@freecorps/ember-sentry`).
 * `origins`: the other origins whose pages may call the functions over HTTP (actions, one-shot calls).
 * `admitShard`: which shards a client may reach, asked before the shard is.
 */
export function defineApp<const Env extends PropertyValidators = {}>(
  opts: {
    env?: Env;
    /**
     * Names of `env` vars that are not secret and that queries and mutations may read through the module-level `env`
     * of `./_generated/server` (#245). Any other read inside a query or mutation throws `EnvNotPublic`; actions, HTTP
     * actions and module scope read every var.
     */
    publicEnv?: readonly (keyof Env & string)[];
    limits?: Partial<Limits>;
    storage?: AppStorage;
    /**
     * The app's screens in the Ember Dashboard (contracts.md "Declarative screens"), naming its functions by reference
     * (`internal.jobs.list` from `./_generated/api`). The refs are checked against the app's functions when it is
     * composed (codegen, the Worker).
     */
    dashboard?: DashboardSpecInput;
    /** Ephemeral channels sockets may join (contracts.md "Feature `ephemeral`"). */
    channels?: ChannelsConfig;
    /** One small computed row per shard, where an action can list them (`defineProjection`, contracts.md "Projections"). */
    projections?: readonly ProjectionDefinition[];
    /**
     * Told of every unhandled function error (not `defineErrors` errors, not validation/auth refusals), wherever it
     * happened; it never changes the caller's result, and its own failures are only logged. Off when not given.
     */
    onError?: FunctionErrorHandler;
    /**
     * The other origins whose pages may call the functions over HTTP and read the answers (CORS), such as
     * `["https://app.example.com"]` or `(env) => [env.WEB_URL]`: exact origins, `http:` only for localhost, each whole in
     * one variable (one made of parts is refused when a part is not set or empty). List only
     * origins whose pages you control: with the app's own auth, Better Auth takes them as `trustedOrigins` too, so they may
     * also send requests with the visitor's cookie, be redirected to after a sign-in (`callbackURL`), and do what the
     * `oauthPopup`, `oAuthProxy`, passkey, SSO and OAuth provider plugins let a trusted origin do (README of
     * @freecorps/ember-auth, "Origins"). A page on the Worker's own origin, the WebSocket and code that runs on a server
     * need none of it. contracts.md "Origins".
     */
    origins?: OriginsInput<Env>;
    /**
     * Which shards a client may reach. The Worker asks before it touches the shard, so a name that somebody invents makes no
     * Durable Object: `(identity, { kind, key }) => kind !== "org" || identity?.claims?.org === key`. For callers who are anonymous,
     * `organizationExists(key)`. Asked for each call over HTTP
     * and each socket of a client (`request.via`); an upload needs a ticket that the shard signed. What the app itself calls (`ctx.runMutation`, jobs, HTTP actions, Better Auth's
     * copies) is not asked about. It adds to the functions' own checks and replaces none. For sockets, give the clients `tokenInUpgrade: true`.
     * contracts.md "Admitting a shard".
     */
    admitShard?: AdmitShard<Env>;
  } = {},
): AppDefinition<{}, Env> {
  const env = (opts.env ?? {}) as Env;
  if (opts.dashboard !== undefined) checkDashboardShape(opts.dashboard, "defineApp");
  const dashboard = opts.dashboard;
  const limits = checkLimits(opts.limits, "defineApp");
  const storage = checkStorage(opts.storage);
  const channels = checkChannels(opts.channels);
  // Against the schema, and each other: `composeApp`.
  if (opts.projections !== undefined && !Array.isArray(opts.projections)) throw new Error("defineApp: projections must be an array of what defineProjection(name, options) returns");
  const projections = Object.freeze([...(opts.projections ?? [])]);
  if (opts.onError !== undefined && typeof opts.onError !== "function") throw new Error("defineApp: onError must be a function ((report, env) => void | Promise<void>)");
  const onError = opts.onError;
  const origins = appOrigins(opts.origins);
  if (opts.admitShard !== undefined && typeof opts.admitShard !== "function") throw new Error("defineApp: admitShard must be a function ((identity, { shard, kind, key, via, env, ip, ipKey, organizationExists }) => boolean | Promise<boolean>)");
  const admitShard = opts.admitShard as AdmitShard | undefined;
  const publicEnv = checkPublicEnv(opts.publicEnv, env);
  for (const [k, val] of Object.entries(env)) {
    if (!ENV_NAME.test(k)) throw new Error(`defineApp: env ${JSON.stringify(k)} must be UPPER_SNAKE_CASE`);
    if (k.startsWith("EMBER_")) throw new Error(`defineApp: env ${k}: EMBER_* names are managed by ember`);
    const shape = (val as GenericValidator).shape;
    if (!shape || !["string", "literal", "union"].includes(shape.kind)) throw new Error(`defineApp: env ${k} must be a v.string() (or literal/union of strings): env vars are strings`);
  }
  const make = (components: readonly Installed[]): AppDefinition<any, Env> =>
    Object.freeze({
      [IS_APP]: true as const,
      components,
      env,
      publicEnv,
      limits,
      storage,
      channels,
      projections,
      dashboard,
      onError,
      ...(origins ? { origins } : {}),
      ...(admitShard ? { admitShard } : {}),
      use(c: AnyComponentDefinition, opts: InstallOptions<unknown> = {}) {
        return make([...components, install(c, opts, components)]);
      },
    });
  return make([]);
}

function checkPublicEnv(names: unknown, env: PropertyValidators): readonly string[] {
  if (names === undefined) return Object.freeze([]);
  if (!Array.isArray(names)) throw new Error("defineApp: publicEnv must be an array of names declared in env");
  const seen = new Set<string>();
  for (const n of names) {
    if (typeof n !== "string" || !Object.hasOwn(env, n)) throw new Error(`defineApp: publicEnv names ${JSON.stringify(n)}, which env does not declare`);
    if (seen.has(n)) throw new Error(`defineApp: publicEnv lists ${n} twice`);
    seen.add(n);
  }
  return Object.freeze([...seen]);
}

const checkedEnvs = new WeakMap<object, WeakMap<object, Record<string, unknown>>>();

/**
 * `ctx.env` of an action with declared vars: those are checked when read (missing or invalid → `EnvMissing`), the rest
 * (bindings, undeclared vars) pass through. One view per env and declaration, so an app may keep a client by `ctx.env`.
 */
export function checkedEnv(env: Record<string, unknown>, declared: PropertyValidators | undefined): Record<string, unknown> {
  if (!declared || !Object.keys(declared).length) return env;
  let views = checkedEnvs.get(env);
  if (!views) checkedEnvs.set(env, (views = new WeakMap()));
  let view = views.get(declared);
  if (!view) views.set(declared, (view = checkedView(env, declared)));
  return view;
}
const checkedView = (env: Record<string, unknown>, declared: PropertyValidators): Record<string, unknown> =>
  new Proxy(env, {
    get(target, prop, receiver) {
      const value = Reflect.get(target, prop, receiver);
      if (typeof prop !== "string" || !Object.hasOwn(declared, prop)) return value;
      const v = declared[prop]!;
      if (value === undefined && v.isOptional === "optional") return undefined;
      const r = v.validate(value);
      if (value === undefined || !r.ok) {
        throw new EmberError(
          "EnvMissing",
          value === undefined ? `env ${prop} is not set: \`ember env set ${prop}\` (or add it to .dev.vars for ember dev)` : `env ${prop} is invalid: ${r.ok ? "" : r.message}`,
        );
      }
      return value;
    },
  });

export const isAppDefinition = (x: unknown): x is AppDefinition<any> => typeof x === "object" && x !== null && (x as any)[IS_APP] === true;
export const isComponentDefinition = (x: unknown): x is AnyComponentDefinition => typeof x === "object" && x !== null && (x as { [IS_COMPONENT]?: unknown })[IS_COMPONENT] === true;

// ------------------------------------------------------------------------------------------------ typed refs

/** Public functions of a component, as references (what the parent may call). */
export type ComponentApi<C> = C extends ComponentDefinition<any, infer M, any, any> ? FilterApi<ApiFromModules<M>, "public"> : never;
/** `components.<installName>.<module>.<fn>` for an app (or a component's children). */
export type ComponentsApi<A> =
  A extends AppDefinition<infer Cs>
    ? { [K in keyof Cs]: ComponentApi<Cs[K]> }
    : A extends ComponentDefinition<any, any, any, infer Ch>
      ? { [K in keyof Ch]: ComponentApi<Ch[K]> }
      : never;

/** Runtime `components`: `components.rl.lib.limit` is a reference to "@rl/lib:limit". */
function createComponentsProxy(path: string[] = []): any {
  return new Proxy(
    {},
    {
      get(_, prop) {
        if (prop === FUNCTION_NAME_SYMBOL) {
          if (path.length < 3) throw new Error(`Expected components.<name>.<module>.<function>, got components.${path.join(".")}`);
          return `@${path[0]}/${path.slice(1, -1).join("/")}:${path[path.length - 1]}`;
        }
        if (typeof prop === "symbol" || prop === "then" || prop === "toJSON") return undefined;
        return createComponentsProxy([...path, prop]);
      },
    },
  );
}
const FUNCTION_NAME_SYMBOL = Symbol.for("ember.functionName");
/** Untyped `components` (codegen re-exports it typed as `ComponentsApi<typeof app>`). */
export const anyComponents: any = createComponentsProxy();
/** Typed `components` for an app or component definition (for code that does not use codegen). */
export function componentsOf<A extends AppDefinition<any> | AnyComponentDefinition>(_def?: A): ComponentsApi<A> {
  return anyComponents;
}

/**
 * A handle to a function, usable from any scope: pass it to a component (callbacks, workflow steps) and the
 * component can call or schedule it with `ctx.runMutation(handle, args)` / `ctx.scheduler.runAfter(0, handle)`.
 * Create it in the app (root scope) from an `api`/`internal` reference.
 */
export type FunctionHandle<Type extends FunctionType = FunctionType, Args = any, Ret = any> = string & FunctionReference<Type, "internal", Args, Ret>;
export function createFunctionHandle<F extends AnyFunctionReference>(ref: F | string): FunctionHandle<F["_type"], F["_args"], F["_returnType"]> {
  const name = getFunctionName(ref as AnyFunctionReference);
  if (name.startsWith("&")) return name as any;
  return `&${name}` as any;
}
/**
 * @internal For a component's client, which has the caller's `ctx`: the handle to `ref` as that caller names it. In a
 * component that is its own function (or its child's), so the handle has its install path; without it, it would name the
 * app's function of that name (#624, #636). A handle is taken as it is.
 */
export function functionHandleFrom<F extends AnyFunctionReference>(ctx: object, ref: F | string): FunctionHandle<F["_type"], F["_args"], F["_returnType"]> {
  const own = (ctx as { component?: { name: string } }).component?.name;
  const name = getFunctionName(ref as AnyFunctionReference);
  return createFunctionHandle<F>(own && !name.startsWith("&") ? `&${own.split("/").map((p) => `@${p}/`).join("")}${name}` : ref);
}

// ------------------------------------------------------------------------------------------------ scopes

/** A component scope: `path` [] is the app. */
export interface Scope {
  readonly path: readonly string[];
  /** `@a/@b/` ("" for the app). */
  readonly prefix: string;
  /** `a/b` ("" for the app): the key in `manifest.components`. */
  readonly key: string;
  /** logical -> physical table name. */
  readonly tables: ReadonlyMap<string, string>;
  /** physical -> logical. */
  readonly logical: ReadonlyMap<string, string>;
  /** Install config (undefined for the app). */
  readonly config: unknown;
  /** Install name of the innermost component ("" for the app). */
  readonly name: string;
}

export type ComponentManifest = {
  /** The component's definition name (e.g. "rateLimit"). */
  component: string;
  /** logical -> physical tables. */
  tables: Record<string, string>;
  /** Where its HTTP routes are mounted. */
  httpPrefix: string;
  /** Bindings it asked for (deploy provisions them). */
  bindings?: ComponentBinding[];
  /** Queues it owns: `queue` is the suffix after `ember-<project>-<env>-` (deploy creates, binds and consumes them). */
  queues?: ComponentQueueManifest[];
  /** It hooks the Worker's `email()` handler. */
  email?: true;
};

export type ComponentQueueManifest = {
  name: string;
  queue: string;
  binding: string;
  consumer?: ComponentQueueDef["consumer"];
};

/** Splits `@a/@b/mod:fn` into its scope path (["a", "b"]) and the rest ("mod:fn"). */
export function splitFunctionName(name: string): { path: string[]; local: string } {
  const path: string[] = [];
  let rest = name;
  while (rest.startsWith("@")) {
    const i = rest.indexOf("/");
    if (i < 0) break;
    path.push(rest.slice(1, i));
    rest = rest.slice(i + 1);
  }
  return { path, local: rest };
}

export const scopePrefix = (path: readonly string[]) => path.map((p) => `@${p}/`).join("");

export type ResolvedRef = { name: string; via: "own" | "child" | "handle" };

/**
 * Resolves a reference from the scope `from`: `&<abs>` is a handle (absolute); `@child/mod:fn` is a direct child's
 * function; anything else is the caller's own scope. Throws FunctionNotFound for grandchildren.
 */
export function resolveReference(from: readonly string[], ref: AnyFunctionReference | string): ResolvedRef {
  const raw = getFunctionName(ref as AnyFunctionReference);
  if (raw.startsWith("&")) return { name: raw.slice(1), via: "handle" };
  const prefix = scopePrefix(from);
  if (raw.startsWith("@")) {
    const { path } = splitFunctionName(raw);
    if (path.length !== 1) throw new EmberError("FunctionNotFound", `Function ${raw} not found (only direct child components are reachable)`);
    return { name: prefix + raw, via: "child" };
  }
  return { name: prefix + raw, via: "own" };
}

/** Everything the engine and runtime need about an app's components; cached per schema. */
export class ComponentScopes {
  readonly root: Scope;
  /**
   * The replication applier's scope (`_ember:replicaApply`, replica.ts): the app's scope, plus every component table
   * under its physical name, so a component's `.replicated()` table (`flags$flags`) gets its copies like an app's.
   * Only the applier runs in it; every other function keeps its own scope.
   */
  readonly applier: Scope;
  private readonly byKey = new Map<string, Scope>();
  private readonly prefixToTable = new Map<string, string>();

  constructor(manifest: SchemaManifest, configs: ReadonlyMap<string, unknown> = new Map()) {
    const rootTables = new Map<string, string>();
    for (const t of Object.keys(manifest.tables)) if (!t.includes(TABLE_SEP)) rootTables.set(t, t);
    this.root = scope([], rootTables, undefined);
    this.applier = scope([], new Map(Object.keys(manifest.tables).map((t) => [t, t])), undefined);
    this.byKey.set("", this.root);
    for (const [key, c] of Object.entries(manifest.components ?? {})) {
      const path = key.split("/");
      this.byKey.set(key, scope(path, new Map(Object.entries(c.tables)), configs.get(key)));
    }
    for (const [name, t] of Object.entries(manifest.tables)) this.prefixToTable.set(t.idPrefix, name);
  }

  get hasComponents(): boolean {
    return this.byKey.size > 1;
  }

  scope(path: readonly string[]): Scope | undefined {
    return this.byKey.get(path.join("/"));
  }

  /** The scope a function runs in (from its name); undefined if the component is not installed. */
  scopeOfFunction(name: string): Scope | undefined {
    return this.scope(splitFunctionName(name).path);
  }

  /**
   * Physical table of an id (any scope); undefined if malformed (same rule as `Engine.tableOfId`: `idPrefix`, then
   * `foreign` for ids an import brought, foreignIds.ts).
   */
  physicalTableOfId(id: string, foreign?: (id: string) => string | undefined): string | undefined {
    const prefix = idPrefix(id);
    return prefix !== undefined ? this.prefixToTable.get(prefix) : foreign?.(id);
  }

  /** The table an id belongs to as `s` sees it: its logical name inside `s`, or the physical name otherwise. */
  tableOfIdIn(s: Scope, id: string, foreign?: (id: string) => string | undefined): string | undefined {
    const t = this.physicalTableOfId(id, foreign);
    if (t === undefined) return undefined;
    return s.logical.get(t) ?? `${TABLE_SEP}${t}`;
  }
}

function scope(path: string[], tables: Map<string, string>, config: unknown): Scope {
  const logical = new Map<string, string>();
  for (const [l, p] of tables) logical.set(p, l);
  return Object.freeze({ path, prefix: scopePrefix(path), key: path.join("/"), tables, logical, config, name: path[path.length - 1] ?? "" });
}

const scopesCache = new WeakMap<object, ComponentScopes>();
/** Cached `ComponentScopes` of a schema (composed or plain). */
export function scopesOf(schema: { manifest: SchemaManifest; componentConfigs?: ReadonlyMap<string, unknown> }): ComponentScopes {
  let s = scopesCache.get(schema);
  if (!s) scopesCache.set(schema, (s = new ComponentScopes(schema.manifest, schema.componentConfigs)));
  return s;
}

/**
 * Checks that `name`, called from scope `from` through `via`, may run: a child's function must be public, and none is the runtime's.
 * Returns the registered function.
 */
export function checkAccess(
  fns: ReadonlyMap<string, AnyRegisteredFunction | RegisteredHttpAction>,
  r: ResolvedRef,
): AnyRegisteredFunction | RegisteredHttpAction {
  if (isRuntimeFunction(r.name)) throw runtimeFunctionError(r.name);
  const f = fns.get(r.name);
  if (!f || (r.via === "child" && f.type !== "httpAction" && f.visibility !== "public")) {
    throw new EmberError("FunctionNotFound", `Function ${r.name} not found`);
  }
  return f;
}

// ------------------------------------------------------------------------------------------------ composition

export interface ComposedApp {
  /** One schema: app tables + every component's tables (physical names), `manifest.components` filled. */
  schema: SchemaDefinition<any, any>;
  /** Flat `{ "mod:fn": f, "@rl/lib:limit": f }`. */
  functions: Record<string, AnyRegisteredFunction | RegisteredHttpAction>;
  /** App routes first, then each component's routes under its prefix. */
  routes: Array<HttpRoute & { scope: string[] }>;
  /** Install key ("a/b") -> config. */
  configs: Map<string, unknown>;
  /** Crons declared by components (absolute function names, cron names `@<install>/<name>`). */
  crons: CronDef[];
  /** Component queues: the consumer the Worker dispatches a batch to, by queue suffix. */
  queues: ComposedQueue[];
  /** Component `email()` hooks, in install order. */
  email: ComposedEmailHook[];
  /** Dashboard screens: the app's first (key ""), then each install's, with absolute function names. */
  dashboards: DashboardManifest[];
  /** The function that hears of an install's failed jobs, by the prefix of the install's functions (absolute names). */
  jobFailed: JobFailedHandlers;
}

/** `ComposedApp.jobFailed`. */
export type JobFailedHandlers = ReadonlyMap<string, string>;

/** The arguments of a component's `jobFailed` mutation. */
export const jobFailedArgs = {
  jobId: v.string(),
  /** The job's function, as the component names it (`lib:run`). */
  fn: v.string(),
  args: v.any(),
  /** `<code>: <message>`, as `ctx.scheduler.get` shows it. */
  error: v.string(),
};

/** The job that tells a component that its job failed for good; null when nobody is to be told. */
export function jobFailedNotice(handlers: JobFailedHandlers | undefined, job: { jobId: string; fn: string; error: string }, args: () => unknown): { fn: string; args: Record<string, unknown> } | null {
  if (!handlers?.size) return null;
  const prefix = scopePrefix(splitFunctionName(job.fn).path);
  const fn = handlers.get(prefix);
  // The notice's own failure tells nobody: no loop.
  if (fn === undefined || fn === job.fn) return null;
  return { fn, args: { jobId: job.jobId, fn: job.fn.slice(prefix.length), args: args(), error: job.error } };
}

export interface ComposedQueue extends ComponentQueueManifest {
  scope: string[];
  def: ComponentQueueDef;
  config: unknown;
}
export interface ComposedEmailHook {
  scope: string[];
  def: ComponentEmailDef;
  config: unknown;
}

/**
 * The runtime's own queue producers (#219): `EMBER_ACTIONS` / `EMBER_INDEXING` and their partitions `…_<i>`. A
 * component binding under one of these names would receive (or replace) action jobs or index deliveries. The one
 * naming rule for these bindings: `composeApp` refuses them, and the CLI reads partition bindings with
 * `PARTITION_QUEUE_BINDING`.
 */
export const RESERVED_QUEUE_BINDING = /^EMBER_(?:ACTIONS|INDEXING)(?:_[0-9]+)?$/;
/** The partition bindings alone (`EMBER_ACTIONS_<i>` / `EMBER_INDEXING_<i>`): `RESERVED_QUEUE_BINDING` without partition 0. */
export const PARTITION_QUEUE_BINDING = /^EMBER_(?:ACTIONS|INDEXING)_[0-9]+$/;

/** Physical queue name of a component queue: `ember-<project>-<env>-<suffix>` (Cloudflare: max 63, [a-z0-9-]). */
export function componentQueueName(project: string, env: string, suffix: string): string {
  return `ember-${project}-${env}-${suffix}`;
}

/** The shard a component hook's ActionCtx targets. */
export function hookShard(shard: string | ((config: any) => string) | undefined, config: unknown): string {
  return typeof shard === "function" ? shard(config) : (shard ?? "global:main");
}

/**
 * Composes an app with its installed components (`ember/ember.config.ts`). Without components the schema is the
 * app's own (same manifest, same hash), so existing deployments are not migrated.
 */
export function composeApp(input: { schema: SchemaDefinition<any, any>; functions?: unknown; app?: AppDefinition<any> | null; http?: HttpRouter | null }): ComposedApp {
  checkProjections(input.app?.projections ?? [], input.schema.manifest);
  const appFns = flattenFunctions(input.functions ?? {});
  for (const name of appFns.keys()) {
    if (name.startsWith("@") || name.startsWith("&")) throw new Error(`Function name ${name}: "@" and "&" are reserved for components and handles`);
  }
  const functions: ComposedApp["functions"] = Object.fromEntries(appFns);
  const routes: ComposedApp["routes"] = (input.http?.routes ?? []).map((r) => ({ ...r, scope: [] }));
  const configs = new Map<string, unknown>();
  const crons: CronDef[] = [];
  const queues: ComposedQueue[] = [];
  const email: ComposedEmailHook[] = [];
  const dashboards: DashboardManifest[] = [];
  const jobFailed = new Map<string, string>();
  if (input.app?.dashboard !== undefined) dashboards.push({ key: "", component: null, ...mountDashboard(resolveDashboard(input.app.dashboard, appFns, "defineApp", "app", input.http?.routes ?? []), "/") });
  // (A component's `.due()` names a function of its own: `rewriteComponentDue`.)
  for (const [t, { due }] of Object.entries(input.schema.manifest.tables)) {
    for (const d of due ?? []) if (isRuntimeFunction(d.fn)) throw new Error(`Table ${t}: index ${d.index}: .due(): ${runtimeFunctionError(d.fn).message}`);
  }
  const installed = input.app?.components ?? [];
  if (!installed.length) return { schema: input.schema, functions, routes, configs, crons, queues, email, dashboards, jobFailed };

  const base = input.schema.manifest;
  const tables: Record<string, TableManifest> = { ...base.tables };
  const prefixes = new Map(Object.values(base.tables).map((t) => [t.idPrefix, true]));
  const components: Record<string, ComponentManifest> = {};
  const kinds = new Map(input.schema.indexKinds);

  /** The references of the installs' configs: whether there is such a function is known once all of them are there. */
  const named: Array<{ ref: ResolvedRef; written: string; where: string; by: string }> = [];
  /** The functions of those configs whose type the component's validator says (`configFunction(type)`). */
  const typed: Array<{ name: string; where: string; types: FunctionType[] }> = [];
  /** An install's config, with the handles of the functions of `path`, which wrote it (`ConfigFunction`). */
  const configOf = (inst: Installed, path: string[], key: string): unknown =>
    // (None: installed by an `ember-server` from before them.)
    ((inst.references ?? []) as Installed["references"]).reduce<unknown>((config, { at, name }) => {
      const where = `Component ${key}: ${fieldOf(at)}`;
      if (name.startsWith("@") && splitFunctionName(name).path.length !== 1) throw new Error(`${where}: ${name} is not reachable (only a direct child's functions are)`);
      const ref = resolveReference(path, name);
      named.push({ ref, written: name, where, by: path.length && ref.via !== "handle" ? `component ${path.join("/")}` : "the app" });
      return ref.via === "handle" ? config : withAt(config, at, `&${ref.name}`);
    }, inst.config);

  const walk = (list: readonly Installed[], path: string[], mount: string) => {
    for (const inst of list) {
      const p = [...path, inst.name];
      const key = p.join("/");
      const config = configOf(inst, path, key);
      // (A handle, that is: a bare name means what the component says.)
      if (inst.component.config) for (const { at, value, types } of functionsAsked(inst.component.config.shape, config)) if (value.startsWith("&")) typed.push({ name: value.slice(1), where: `Component ${key}: ${fieldOf(at)}`, types });
      const ns = p.join(TABLE_SEP) + TABLE_SEP;
      const c = inst.component;
      const own: Record<string, string> = {};
      const m = c.schema?.manifest;
      for (const t of Object.keys(m?.tables ?? {})) own[t] = ns + t;
      const omit = new Set(c.omitIndexes?.(config, key.replace(/\//g, "_")) ?? []);
      for (const o of omit) {
        const [t, index] = o.split(".");
        if (!m?.tables[t!]?.indexes.some((i) => i.name === index)) throw new Error(`Component ${key}: omitIndexes names unknown index ${JSON.stringify(o)}`);
      }
      for (const [t, tm] of Object.entries(m?.tables ?? {})) {
        const physical = own[t]!;
        const idPrefix = ns + tm.idPrefix;
        if (prefixes.has(idPrefix)) throw new Error(`Component ${key}: id prefix ${idPrefix} is taken`);
        prefixes.set(idPrefix, true);
        const indexes = omit.size ? tm.indexes.filter((i) => !omit.has(`${t}.${i.name}`)) : tm.indexes;
        const where = `Component ${key}: table ${t}`;
        if (tm.within && omit.has(`${t}.${tm.within.index}`)) throw new Error(`Component ${key}: omitIndexes names ${t}.${tm.within.index}, which .within() needs`);
        if (tm.retain) throw new Error(`${where}: .retain() is for the app's tables: a component's do not go to the archive yet`);
        tables[physical] = {
          ...tm,
          idPrefix,
          indexes,
          document: rewriteIds(tm.document, own, where) as ObjectShape,
          ...(tm.variants ? { variants: tm.variants.map((x) => rewriteIds(x, own, where) as ObjectShape) } : {}),
          ...(tm.within ? { within: { ...tm.within, table: own[tm.within.table]! } } : {}),
          ...(tm.global ? { global: rewriteComponentGlobal(tm.global, key, t, indexes, where) } : {}),
        };
      }
      for (const [k, kind] of c.schema?.indexKinds ?? []) {
        const mine = kinds.get(k);
        if (mine && mine !== kind) throw new Error(`Component ${key}: index kind ${k} differs from the app's`);
        kinds.set(k, kind as IndexKind);
      }
      const prefix = mount === "/" ? inst.httpPrefix : mount + (inst.httpPrefix === "/" ? "" : inst.httpPrefix);
      const bindings = c.bindings?.(config, key.replace(/\//g, "_")) ?? [];
      for (const b of bindings) if (RESERVED_QUEUE_BINDING.test(b.name)) throw new Error(`Component ${key}: the binding name ${b.name} is reserved for Ember's queues`);
      const qs: ComponentQueueManifest[] = [];
      for (const [qname, def] of Object.entries(c.queues ?? {})) {
        const suffix = `${p.join("-")}-${qname}`.toLowerCase().replace(/_/g, "-");
        const binding = def.binding ?? `EMBER_Q_${p.join("_")}_${qname}`.toUpperCase().replace(/-/g, "_");
        if (RESERVED_QUEUE_BINDING.test(binding)) throw new Error(`Component ${key}: queue ${qname}: the binding name ${binding} is reserved for Ember's queues`);
        if (queues.some((q) => q.queue === suffix)) throw new Error(`Component ${key}: queue ${suffix} is declared twice`);
        if (queues.some((q) => q.binding === binding) || bindings.some((b) => b.name === binding)) throw new Error(`Component ${key}: binding ${binding} is declared twice`);
        const m: ComponentQueueManifest = { name: qname, queue: suffix, binding, ...(def.consumer ? { consumer: def.consumer } : {}) };
        qs.push(m);
        queues.push({ ...m, scope: p, def, config });
      }
      if (c.email) email.push({ scope: p, def: c.email, config });
      components[key] = {
        component: c.name,
        tables: own,
        httpPrefix: prefix,
        ...(bindings.length ? { bindings } : {}),
        ...(qs.length ? { queues: qs } : {}),
        ...(c.email ? { email: true as const } : {}),
      };
      configs.set(key, config);
      if (c.dashboard) {
        const shard = c.dashboardShard === undefined ? "global:main" : hookShard(c.dashboardShard, config);
        if (typeof shard !== "string" || !/^[A-Za-z][A-Za-z0-9_]*:.+$/.test(shard)) throw new Error(`Component ${key}: dashboardShard must be "<kind>:<key>" (got ${JSON.stringify(shard)})`);
        dashboards.push({ key, component: c.name, ...mountDashboard(prefixDashboard(c.dashboard, scopePrefix(p)), prefix), ...(shard !== "global:main" ? { shard } : {}) });
      }
      if (c.jobFailed !== undefined) jobFailed.set(scopePrefix(p), scopePrefix(p) + c.jobFailed);
      const ownFns = flattenFunctions(c.functions);
      for (const [name, f] of ownFns) {
        if (name.startsWith("@") || name.startsWith("&")) throw new Error(`Component ${key}: function name ${name} is reserved`);
        functions[scopePrefix(p) + name] = f;
      }
      // Due bindings (due.ts, §7.3): the handler is the component's own function, the binding keyed by the physical table.
      for (const [t, tm] of Object.entries(m?.tables ?? {})) {
        if (!tm.due?.length) continue;
        const physical = own[t]!;
        const { due: _old, ...rest } = tables[physical]!;
        const ownFn = (fn: string) => {
          const r = resolveReference(p, fn);
          return r.via === "own" && ownFns.has(r.name.slice(scopePrefix(p).length)) ? r.name : null;
        };
        const due = rewriteComponentDue(tm.due, physical, rest.indexes, ownFn, `Component ${key}: table ${t}`);
        tables[physical] = due.length ? { ...rest, due } : rest;
      }
      for (const cron of c.crons ? cronList(c.crons(config, key.replace(/\//g, "_"))) : []) {
        const fn = resolveReference(p, cronFunctionName(cron));
        if (fn.via !== "own" || !ownFns.has(fn.name.slice(scopePrefix(p).length))) {
          throw new Error(`Component ${key}: cron ${cron.name} runs ${cronFunctionName(cron)}, which is not one of its functions`);
        }
        const name = `${scopePrefix(p)}${cron.name}`;
        if (crons.some((x) => x.name === name)) throw new Error(`Component ${key}: cron ${cron.name} is defined twice`);
        crons.push({ ...cron, name, fn: fn.name });
      }
      for (const r of c.http?.routes ?? []) routes.push({ ...r, ...mountRoute(r, prefix), scope: p });
      walk(c.children, p, prefix);
    }
  };
  walk(installed, [], "/");
  for (const { ref, written, where, by } of named) {
    const f = Object.hasOwn(functions, ref.name) ? functions[ref.name] : undefined;
    if (!f || f.type === "httpAction") throw new Error(`${where}: ${written} is ${f ? "an HTTP action" : "not a function"} of ${by}. A reference in a component's config names a function of whoever writes the config`);
    if (ref.via === "child" && f.visibility !== "public") throw new Error(`${where}: ${written} is internal to the component that ${by} installs`);
  }
  for (const { name, where, types } of typed) {
    // (A handle in a text that names nothing fails when it is called, as it did.)
    const f = Object.hasOwn(functions, name) ? functions[name] : undefined;
    if (f && !types.some((t) => t === f.type)) throw new Error(`${where}: ${name} is ${a(f.type)}, and ${types.map(a).join(" or ")} goes there`);
  }
  checkGlobalIndexes(tables);

  const body: Omit<SchemaManifest, "hash" | "version"> = {
    formatVersion: 1,
    schemaValidation: base.schemaValidation,
    tables,
    shards: base.shards,
    components,
  };
  const hash = manifestHash(body);
  const manifest: SchemaManifest = Object.freeze({ version: hash, hash, ...body });
  const schema = Object.create(SchemaDefinition.prototype) as SchemaDefinition<any, any> & { componentConfigs: Map<string, unknown> };
  Object.assign(schema, {
    manifest,
    indexKinds: kinds,
    tables: input.schema.tables,
    shards: input.schema.shards,
    componentConfigs: configs,
    // The app's own private SQL tables stay with the composed schema (components declare none).
    ...(input.schema.privateSql ? { privateSql: input.schema.privateSql } : {}),
  });
  return { schema, functions, routes, configs, crons, queues, email, dashboards, jobFailed };
}

function mountRoute(r: HttpRoute, prefix: string): Pick<HttpRoute, "path" | "pathPrefix"> {
  const out = r.path !== undefined ? { path: mountPath(prefix, r.path) } : { pathPrefix: mountPath(prefix, r.pathPrefix!) };
  assertNotReserved((out.path ?? out.pathPrefix)!);
  return out;
}

/**
 * Rewrites `v.id("<logical>")` to the physical table names of the component. A component's documents may only
 * reference its own tables: the app's tables (and other components') are outside its scope — it could store
 * such an id but never `db.get` it, and `v.id` args naming them never validate — so they are refused here,
 * at composition, instead of being left pointing at whatever table happens to have that name. Store ids of
 * app documents as `v.string()` (opaque to the component), as the push component does with `userId`.
 */
function rewriteIds(s: Shape, own: Record<string, string>, where: string): Shape {
  const walk = (x: unknown): unknown => {
    if (Array.isArray(x)) return x.map(walk);
    if (x && typeof x === "object") {
      const o = x as Record<string, unknown>;
      if (o.kind === "id" && typeof o.table === "string") {
        const physical = own[o.table];
        if (physical === undefined) {
          throw new Error(
            `${where}: v.id(${JSON.stringify(o.table)}) does not name a table of this component (it has: ${Object.keys(own).join(", ") || "none"}). ` +
              `Components may only reference their own tables; store ids of app documents as v.string()`,
          );
        }
        return { ...o, table: physical };
      }
      return Object.fromEntries(Object.entries(o).map(([k, val]) => [k, walk(val)]));
    }
    return x;
  };
  return walk(toJSONValue(s as any)) as Shape;
}

/** Stable description of an app's components for tooling (codegen manifest). */
export function describeComponents(manifest: SchemaManifest): string {
  return canonicalJson(toJSONValue((manifest.components ?? {}) as any));
}

export { IS_FUNCTION };
