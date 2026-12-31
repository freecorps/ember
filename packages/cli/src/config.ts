// `ember.json` (PLAN §21): one project per file, N environments, resources named `ember-<project>-<env>`.

import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";

/**
 * `auth` in ember.json (PLAN §9, §21). With `ember/auth.config.ts` the project runs its own `Auth` DO; with `from` it
 * trusts another Ember project's JWTs (SSO through its JWKS) and has no `Auth` DO.
 */
export interface AuthSettings {
  /**
   * SSO: the identity project, as its public URL (its Worker serves `<from>/api/auth/jwks`) or as its name in the
   * account registry (`"<project>"` or `"<project>/<env>"`; `ember deploy` resolves it and records the link).
   */
  from?: string;
  /**
   * With `from`: ask the origin whether a JWT's session (`sid`) is still alive before `sensitive` functions run
   * (PLAN §22 L14; without it they are refused for JWTs of `from`). Ember POSTs a signed `{ sid, sub }` to `url`; the
   * shared secret is the Worker secret `secretEnv` (default SESSION_LOOKUP_SECRET, `ember env set`; `.dev.vars` in
   * `ember dev`). The origin checks it with `@freecorps/ember-auth/session-lookup`.
   */
  sessionLookup?: SessionLookupConfig;
  /**
   * With `from`: take session tokens of an origin that issues JWTs but has no `/token` to exchange one at. Their identity
   * has none of the claims that only those JWTs have, so they are refused unless this is true (#651).
   */
  sessionsWithoutClaims?: boolean;
  /**
   * With `from`: how many session tokens of one client address the origin may refuse within a minute, before no more of that address are asked
   * about until the minute is over (HTTP 429). Default 120; false: no limit. Counted in each isolate: a brake, not a guarantee (#674).
   */
  refusedChecksPerMinute?: number | false;
  /**
   * With `from`: the issuer (`iss`) of the origin's JWTs, when it is not the origin of `from`: Better Auth's `jwt.issuer`, or
   * the origin served under another hostname than its own. A credential of another issuer is refused (#651).
   */
  issuer?: string;
  /** Public URL of this deployment (JWT issuer, Better Auth `baseURL`). Default: the workers.dev URL. */
  url?: string;
  /** Shard that receives `internal.users.sync` (profile sync outbox). Default "global:main". */
  syncShard?: string;
  /**
   * Turnstile captcha on sign-up, sign-in and password reset (Better Auth's captcha plugin, checked in the Worker
   * before any password work). The secret is the Worker secret TURNSTILE_SECRET_KEY (`ember env set`; `.dev.vars`
   * in `ember dev`); clients send the widget token in `x-captcha-response`.
   */
  turnstile?: boolean | TurnstileConfig;
}

export interface SessionLookupConfig {
  /** The origin's lookup endpoint (https; http only for localhost). */
  url: string;
  /** Worker secret with the shared secret. Default SESSION_LOOKUP_SECRET. */
  secretEnv?: string;
  /** Longest wait for the origin before refusing (fail closed). Default 2000 ms. */
  timeoutMs?: number;
  /** Reuse an `active` answer this long. Default 0 (every sensitive call asks). */
  cacheMs?: number;
}

/** Default Worker secret of `auth.sessionLookup`. */
export const SESSION_LOOKUP_SECRET_DEFAULT = "SESSION_LOOKUP_SECRET";

export interface TurnstileConfig {
  /** Auth paths that need a token (default `/sign-up/email`, `/sign-in/email`, `/request-password-reset`). */
  endpoints?: string[];
  /** Reject tokens minted for another widget action. */
  expectedAction?: string;
  /** Reject tokens issued for other hostnames. */
  allowedHostnames?: string[];
}

export interface EnvironmentConfig {
  /** Overrides the project's Cloudflare account. */
  account?: string;
  /** Plain-text vars bound into the Worker. */
  vars?: Record<string, string>;
  /** Per-environment overrides of the project's `auth` (e.g. a custom domain as `url`). */
  auth?: AuthSettings;
  /** Overrides the project's `limits` (merged key by key). */
  limits?: WorkerLimits;
  /** Overrides the project's `placement`. */
  placement?: WorkerPlacement;
  /** Overrides the project's `queues` (merged key by key). */
  queues?: QueueSettings;
  /** Overrides the project's `directory` (merged key by key). */
  directory?: DirectorySettings;
  /** Overrides the project's `workersDev`. */
  workersDev?: WorkersDev;
}

/**
 * What the Worker's workers.dev address answers (ember.json `workersDev`). `"public"` (the default): everything. `"admin"`:
 * only `/api/_ember/*`, which needs the admin token, so that clients come through a custom domain or a service binding
 * while `ember` and the dashboard still reach the environment.
 */
export type WorkersDev = "public" | "admin";

/**
 * The shard catalog's layout (ember.json `directory`, docs/design/catalog.md §2, §9.1, §15 row 19). On an existing
 * `global` environment `layout: "buckets"` records intent only: `ember deploy` prints the pending migration and
 * `ember shards directory migrate` performs it. `buckets` (N, a power of two in 16..4096, default 32) is honored only
 * before the environment becomes bucketed; a different value afterwards is refused (`DirectoryLayoutError`).
 * `paidPlan: true` confirms a Paid Workers plan, which N > 32 needs (W18).
 */
export interface DirectorySettings {
  layout?: "global" | "buckets";
  buckets?: number;
  paidPlan?: boolean;
}

/**
 * Job queues (ember.json `queues`). `partitions` (integer 1–32, default 1): how many action and indexing queues the
 * environment gets. Partition 0 is today's `-actions` / `-indexing` queue (bindings `EMBER_ACTIONS` /
 * `EMBER_INDEXING`); partition i ≥ 1 is `-act-<i>` / `-idx-<i>` (`EMBER_ACTIONS_<i>` / `EMBER_INDEXING_<i>`). Each
 * queue takes 5,000 msgs/s and 250 concurrent consumer invocations, and the runtime routes each shard's jobs to one
 * partition, so P queues add up (contracts.md "Queue partitions").
 * With 1 (or absent) nothing changes. A top-level value applies to every environment without its own, previews included.
 */
export interface QueueSettings {
  partitions?: number;
}

/** Bounds of `queues.partitions`. */
export const QUEUE_PARTITIONS_MAX = 32;

/**
 * Worker limits (ember.json `limits`). `cpuMs`: CPU time one invocation of the Worker may use, in ms (Cloudflare's
 * `limits.cpu_ms`; 10–300000 on the paid plan, whose default is 30000). Durable Objects have their own CPU limit per
 * request; this one bounds the Worker (HTTP routing, actions). Absent: not managed (whatever the Worker has stays).
 */
export interface WorkerLimits {
  cpuMs?: number;
}

/**
 * `"smart"`: Smart Placement (Cloudflare runs the Worker near the back ends it talks to: its Durable Objects, the
 * APIs actions call). Absent: not managed (the Worker keeps whatever placement it has).
 */
export type WorkerPlacement = "smart";

/** Bounds of `limits.cpuMs` (Cloudflare Workers, paid plan). */
export const CPU_MS_MIN = 10;
export const CPU_MS_MAX = 300_000;

export interface EmberConfigFile {
  project: string;
  /**
   * Random id of this repository's project, written by the first `ember deploy`. The account registry refuses a
   * project name already registered with another fingerprint (PLAN §21).
   */
  fingerprint?: string;
  /**
   * Execution metrics (Analytics Engine, PLAN §14). Default: on, dataset `ember_metrics` (one per account), every
   * execution recorded. `sample` (0..1) keeps that fraction of successful executions; errors are always kept.
   */
  metrics?: { enabled?: boolean; dataset?: string; sample?: number };
  /**
   * Workers Logs of the deployed Worker. Default `true`: on, every invocation (billed per log line past the plan's
   * allowance). `false`: off. `{ enabled?, head_sampling_rate? }`: on unless `enabled: false`, keeping the fraction
   * `head_sampling_rate` (0..1, default 1) of invocations' logs.
   */
  observability?: boolean | { enabled?: boolean; head_sampling_rate?: number };
  /**
   * Ember Dashboard (PLAN §21): `true` = `ember deploy` keeps this project linked to the account's dashboard (creates
   * it from a terminal, updates its bindings and this project's admin token); `false` = never. Absent: the first
   * `ember deploy` in a terminal asks and writes the answer here; CI and other non-terminals never ask.
   */
  dashboard?: boolean;
  account?: string;
  /** Functions directory, relative to ember.json (default "ember"). */
  functionsDir?: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  /** DO location hint for new shards (passed to the Worker as EMBER_LOCATION_HINT). */
  locationHint?: string;
  environments: Record<string, EnvironmentConfig>;
  /**
   * Optional bindings. `files`: R2 bucket `ember-<project>-<env>` (EMBER_FILES) + queue `-files` + event
   * notifications, provisioned by `ember deploy`; `images`: Images binding (EMBER_IMAGES); `actions`: queue
   * `ember-<project>-<env>-actions` (EMBER_ACTIONS), created with its consumer by `ember deploy` (plus its partitions,
   * `queues.partitions`); `browser`: Browser Rendering binding (EMBER_BROWSER, `ctx.browser`).
   */
  resources?: { files?: boolean; actions?: boolean; images?: boolean; browser?: boolean };
  auth?: AuthSettings;
  /**
   * Worker bundle. `keepNames` (default false): keep `Function.prototype.name` of renamed functions and classes
   * (esbuild `keepNames`), for code that reads it. It wraps every function the bundle creates, Ember's per-call
   * closures included: about 20% of a hot shard's CPU per mutation, so it is off unless asked for. `lazyActions`
   * (default true): modules that export only actions are imported on first use (a chunk of their own, out of every
   * Shard DO's startup); `false` imports every module statically.
   */
  build?: { keepNames?: boolean; lazyActions?: boolean };
  /** Worker limits (`cpuMs`), applied by `ember deploy`; environments may override them. */
  limits?: WorkerLimits;
  /** `"smart"`: Smart Placement, applied by `ember deploy`; environments may override it. */
  placement?: WorkerPlacement;
  /** Job queue partitions (`partitions`), applied by `ember deploy`; environments may override them. */
  queues?: QueueSettings;
  /** The shard catalog's layout (`layout`, `buckets`, `paidPlan`); environments may override it. */
  directory?: DirectorySettings;
  /** `"admin"`: the workers.dev address answers only the operators' API; environments may override it. */
  workersDev?: WorkersDev;
}

export interface Project {
  root: string;
  configPath: string;
  config: EmberConfigFile;
  /** Absolute path of the functions directory (`ember/`). */
  dir: string;
  /** `ember/_generated`. */
  generatedDir: string;
  /** `.ember/` (local state: builds, dev persistence). */
  stateDir: string;
}

export const CONFIG_FILE = "ember.json";
export const DEFAULT_COMPATIBILITY_DATE = "2026-10-01";
const NAME = /^[a-z][a-z0-9-]{0,39}$/;

export class ConfigError extends Error {
  override name = "ConfigError";
}

export function validateConfig(raw: unknown, where = CONFIG_FILE): EmberConfigFile {
  const fail = (msg: string): never => {
    throw new ConfigError(`${where}: ${msg}`);
  };
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) fail("expected a JSON object");
  const c = raw as Record<string, unknown>;
  if (typeof c.project !== "string" || !NAME.test(c.project)) fail(`"project" must match ${NAME} (lowercase, digits, -)`);
  if (c.account !== undefined && typeof c.account !== "string") fail(`"account" must be a string`);
  if (typeof c.compatibilityDate !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(c.compatibilityDate)) fail(`"compatibilityDate" must be YYYY-MM-DD`);
  if (c.compatibilityFlags !== undefined && (!Array.isArray(c.compatibilityFlags) || c.compatibilityFlags.some((f) => typeof f !== "string")))
    fail(`"compatibilityFlags" must be a string array`);
  if (c.locationHint !== undefined && typeof c.locationHint !== "string") fail(`"locationHint" must be a string`);
  if (c.fingerprint !== undefined && (typeof c.fingerprint !== "string" || !/^[A-Za-z0-9-]{8,64}$/.test(c.fingerprint))) fail(`"fingerprint" must be 8–64 letters, digits or -`);
  if (c.metrics !== undefined) {
    const m = c.metrics as Record<string, unknown>;
    if (!m || typeof m !== "object" || Array.isArray(m)) fail(`"metrics" must be an object`);
    if (m.enabled !== undefined && typeof m.enabled !== "boolean") fail(`"metrics.enabled" must be a boolean`);
    if (m.dataset !== undefined && (typeof m.dataset !== "string" || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(m.dataset))) fail(`"metrics.dataset" must be an identifier`);
    if (m.sample !== undefined && (typeof m.sample !== "number" || !(m.sample >= 0 && m.sample <= 1))) fail(`"metrics.sample" must be a number in [0, 1]`);
  }
  if (c.observability !== undefined && typeof c.observability !== "boolean") {
    const o = c.observability as Record<string, unknown>;
    if (!o || typeof o !== "object" || Array.isArray(o)) fail(`"observability" must be a boolean or an object { enabled?, head_sampling_rate? }`);
    for (const k of Object.keys(o)) if (k !== "enabled" && k !== "head_sampling_rate") fail(`"observability.${k}" is unknown (enabled, head_sampling_rate)`);
    if (o.enabled !== undefined && typeof o.enabled !== "boolean") fail(`"observability.enabled" must be a boolean`);
    if (o.head_sampling_rate !== undefined && (typeof o.head_sampling_rate !== "number" || !(o.head_sampling_rate >= 0 && o.head_sampling_rate <= 1)))
      fail(`"observability.head_sampling_rate" must be a number in [0, 1]`);
  }
  if (c.dashboard !== undefined && typeof c.dashboard !== "boolean") fail(`"dashboard" must be a boolean`);
  if (c.functionsDir !== undefined && typeof c.functionsDir !== "string") fail(`"functionsDir" must be a string`);
  if (c.resources !== undefined) {
    const r = c.resources as Record<string, unknown>;
    if (!r || typeof r !== "object" || Array.isArray(r)) fail(`"resources" must be an object`);
    for (const [k, x] of Object.entries(r)) {
      if (!["files", "actions", "images", "browser"].includes(k)) fail(`"resources.${k}" is unknown (files, actions, images, browser)`);
      if (typeof x !== "boolean") fail(`"resources.${k}" must be a boolean`);
    }
    // ctx.browser uses the binding's Quick Actions, available from this compatibility date.
    if (r.browser && typeof c.compatibilityDate === "string" && c.compatibilityDate < "2026-03-24") fail(`"resources.browser" needs "compatibilityDate" >= 2026-03-24 (Browser Rendering quick actions)`);
  }
  if (c.build !== undefined) {
    const b = c.build as Record<string, unknown>;
    if (!b || typeof b !== "object" || Array.isArray(b)) fail(`"build" must be an object`);
    for (const [k, x] of Object.entries(b)) {
      if (k !== "keepNames" && k !== "lazyActions") fail(`"build.${k}" is unknown (keepNames, lazyActions)`);
      if (typeof x !== "boolean") fail(`"build.${k}" must be a boolean`);
    }
  }
  const envs = c.environments;
  if (!envs || typeof envs !== "object" || Array.isArray(envs) || !Object.keys(envs).length) fail(`"environments" must be a non-empty object`);
  const checkAuth = (a: unknown, at: string) => {
    if (a === undefined) return;
    if (!a || typeof a !== "object" || Array.isArray(a)) fail(`${at} must be an object`);
    const o = a as Record<string, unknown>;
    if (o.url !== undefined && (typeof o.url !== "string" || !/^https?:\/\/[^/]+/.test(o.url))) fail(`${at}.url must be an http(s) URL`);
    // SSO: the identity project's URL (a trailing slash or a path is fine: remoteAuth strips trailing slashes and
    // appends its basePath), or its name (`"<project>"` / `"<project>/<env>"`, resolved by `ember deploy`).
    if (o.from !== undefined && (typeof o.from !== "string" || !/^(https?:\/\/[^/\s]+(\/\S*)?|[a-z0-9][a-z0-9-]{0,62}(\/[a-z0-9][a-z0-9-]{0,62})?)$/.test(o.from)))
      fail(`${at}.from must be an http(s) URL, "<project>" or "<project>/<env>"`);
    if (o.sessionLookup !== undefined) {
      const l = o.sessionLookup as Record<string, unknown>;
      if (!l || typeof l !== "object" || Array.isArray(l)) fail(`${at}.sessionLookup must be an object { url, secretEnv?, timeoutMs?, cacheMs? }`);
      if (typeof l.url !== "string" || !/^(https:\/\/[^/\s]+|http:\/\/(localhost|127\.0\.0\.1)(:\d+)?)(\/\S*)?$/.test(l.url)) fail(`${at}.sessionLookup.url must be an https URL (http only for localhost)`);
      if (l.secretEnv !== undefined && (typeof l.secretEnv !== "string" || !/^[A-Za-z_][A-Za-z0-9_]*$/.test(l.secretEnv) || /^EMBER_/.test(l.secretEnv)))
        fail(`${at}.sessionLookup.secretEnv must be an env var name (not EMBER_*: those are managed by ember)`);
      for (const k of ["timeoutMs", "cacheMs"] as const) {
        if (l[k] !== undefined && (typeof l[k] !== "number" || !Number.isInteger(l[k]) || (l[k] as number) < (k === "timeoutMs" ? 1 : 0) || (l[k] as number) > 60_000))
          fail(`${at}.sessionLookup.${k} must be an integer number of milliseconds (${k === "timeoutMs" ? 1 : 0}-60000)`);
      }
      const extra = Object.keys(l).filter((k) => !["url", "secretEnv", "timeoutMs", "cacheMs"].includes(k));
      if (extra.length) fail(`${at}.sessionLookup: unknown key ${extra[0]}`);
    }
    if (o.sessionsWithoutClaims !== undefined && typeof o.sessionsWithoutClaims !== "boolean") fail(`${at}.sessionsWithoutClaims must be a boolean`);
    const r = o.refusedChecksPerMinute;
    if (r !== undefined && r !== false && !(typeof r === "number" && Number.isInteger(r) && r >= 1 && r <= 1_000_000)) fail(`${at}.refusedChecksPerMinute must be an integer from 1 to 1000000, or false for no limit`);
    if (o.issuer !== undefined && (typeof o.issuer !== "string" || !/^\S{1,2048}$/.test(o.issuer))) fail(`${at}.issuer must be the issuer of auth.from's JWTs, as in their "iss"`);
    if (o.syncShard !== undefined && (typeof o.syncShard !== "string" || !/^[A-Za-z][A-Za-z0-9_]{0,63}:\S{1,190}$/.test(o.syncShard)))
      fail(`${at}.syncShard must be a shard name <kind>:<key>`);
    if (o.turnstile !== undefined && typeof o.turnstile !== "boolean") {
      const t = o.turnstile as Record<string, unknown>;
      if (!t || typeof t !== "object" || Array.isArray(t)) fail(`${at}.turnstile must be true, false or an object`);
      const strings = (x: unknown) => Array.isArray(x) && x.every((y) => typeof y === "string" && y.length > 0);
      if (t.endpoints !== undefined && (!strings(t.endpoints) || !(t.endpoints as string[]).every((e) => e.startsWith("/")))) fail(`${at}.turnstile.endpoints must be paths like "/sign-in/email"`);
      if (t.allowedHostnames !== undefined && !strings(t.allowedHostnames)) fail(`${at}.turnstile.allowedHostnames must be a string array`);
      if (t.expectedAction !== undefined && (typeof t.expectedAction !== "string" || !t.expectedAction)) fail(`${at}.turnstile.expectedAction must be a string`);
      const extra = Object.keys(t).filter((k) => !["endpoints", "allowedHostnames", "expectedAction"].includes(k));
      if (extra.length) fail(`${at}.turnstile: unknown key ${extra[0]}`);
    }
  };
  checkAuth(c.auth, `"auth"`);
  const checkLimits = (l: unknown, at: string) => {
    if (l === undefined) return;
    if (!l || typeof l !== "object" || Array.isArray(l)) fail(`${at} must be an object { cpuMs? }`);
    const o = l as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "cpuMs") fail(`${at}.${k} is unknown (cpuMs)`);
    if (o.cpuMs !== undefined && (typeof o.cpuMs !== "number" || !Number.isInteger(o.cpuMs) || o.cpuMs < CPU_MS_MIN || o.cpuMs > CPU_MS_MAX))
      fail(`${at}.cpuMs must be an integer number of milliseconds (${CPU_MS_MIN}-${CPU_MS_MAX})`);
  };
  const checkPlacement = (p: unknown, at: string) => {
    if (p !== undefined && p !== "smart") fail(`${at} must be "smart" (Smart Placement) or absent`);
  };
  const checkQueues = (q: unknown, at: string) => {
    if (q === undefined) return;
    if (!q || typeof q !== "object" || Array.isArray(q)) fail(`${at} must be an object { partitions? }`);
    const o = q as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "partitions") fail(`${at}.${k} is unknown (partitions)`);
    if (o.partitions !== undefined && (typeof o.partitions !== "number" || !Number.isInteger(o.partitions) || o.partitions < 1 || o.partitions > QUEUE_PARTITIONS_MAX))
      fail(`${at}.partitions must be an integer from 1 to ${QUEUE_PARTITIONS_MAX}`);
  };
  const checkDirectory = (d: unknown, at: string) => {
    if (d === undefined) return;
    if (!d || typeof d !== "object" || Array.isArray(d)) fail(`${at} must be an object { layout?, buckets?, paidPlan? }`);
    const o = d as Record<string, unknown>;
    for (const k of Object.keys(o)) if (k !== "layout" && k !== "buckets" && k !== "paidPlan") fail(`${at}.${k} is unknown (layout, buckets, paidPlan)`);
    if (o.layout !== undefined && o.layout !== "global" && o.layout !== "buckets") fail(`${at}.layout must be "global" or "buckets"`);
    if (o.buckets !== undefined && !(typeof o.buckets === "number" && Number.isInteger(o.buckets) && o.buckets >= 16 && o.buckets <= 4096 && (o.buckets & (o.buckets - 1)) === 0)) fail(`${at}.buckets must be a power of two from 16 to 4096`);
    if (o.paidPlan !== undefined && o.paidPlan !== true) fail(`${at}.paidPlan must be true or absent`);
  };
  const checkWorkersDev = (w: unknown, at: string) => {
    if (w !== undefined && w !== "public" && w !== "admin") fail(`${at} must be "public" or "admin" (the workers.dev address answers only the operators' API)`);
  };
  checkLimits(c.limits, `"limits"`);
  checkPlacement(c.placement, `"placement"`);
  checkQueues(c.queues, `"queues"`);
  checkDirectory(c.directory, `"directory"`);
  checkWorkersDev(c.workersDev, `"workersDev"`);
  for (const [name, e] of Object.entries(envs as object)) {
    if (!NAME.test(name)) fail(`environment "${name}" must match ${NAME}`);
    if (!e || typeof e !== "object") fail(`environment "${name}" must be an object`);
    checkAuth((e as EnvironmentConfig).auth, `environments.${name}.auth`);
    checkLimits((e as EnvironmentConfig).limits, `environments.${name}.limits`);
    checkPlacement((e as EnvironmentConfig).placement, `environments.${name}.placement`);
    checkQueues((e as EnvironmentConfig).queues, `environments.${name}.queues`);
    checkDirectory((e as EnvironmentConfig).directory, `environments.${name}.directory`);
    checkWorkersDev((e as EnvironmentConfig).workersDev, `environments.${name}.workersDev`);
  }
  const worker = workerName(c.project as string, Object.keys(envs as object).sort((a, b) => b.length - a.length)[0]!);
  if (worker.length > 63) fail(`project + environment names are too long for a Worker name (${worker})`);
  return c as unknown as EmberConfigFile;
}

/** Finds `ember.json` from `cwd` upwards. */
export function findProjectRoot(cwd = process.cwd()): string | null {
  let dir = resolve(cwd);
  for (;;) {
    if (existsSync(join(dir, CONFIG_FILE))) return dir;
    const up = dirname(dir);
    if (up === dir) return null;
    dir = up;
  }
}

export function loadProject(cwd = process.cwd()): Project {
  const root = findProjectRoot(cwd);
  if (!root) throw new ConfigError(`No ${CONFIG_FILE} found in ${cwd} or its parents. Run \`ember init\` first.`);
  const configPath = join(root, CONFIG_FILE);
  let raw: unknown;
  try {
    raw = JSON.parse(readFileSync(configPath, "utf8"));
  } catch (e) {
    throw new ConfigError(`${configPath}: invalid JSON (${(e as Error).message})`);
  }
  const config = validateConfig(raw, configPath);
  return projectFrom(root, config);
}

export function projectFrom(root: string, config: EmberConfigFile): Project {
  const dir = join(root, config.functionsDir ?? "ember");
  return { root, configPath: join(root, CONFIG_FILE), config, dir, generatedDir: join(dir, "_generated"), stateDir: join(root, ".ember") };
}

/** `ember-<project>-<env>`: the Worker (and prefix for R2/D1/Queues) of one environment. */
export function workerName(project: string, env: string): string {
  return `ember-${project}-${env}`;
}

/** The environment a command that only reads acts on: the one named, else `prod`, else the first of ember.json. */
export function resolveEnv(project: Project, env: string | undefined): { name: string; config: EnvironmentConfig } {
  const envs = project.config.environments;
  const name = env ?? (envs.prod ? "prod" : Object.keys(envs)[0]!);
  const config = envConfig(project, name);
  if (!config) {
    const hint = name.startsWith(PREVIEW_PREFIX) && !envs[PREVIEW_BASE] ? ` (preview environments derive from "environments.${PREVIEW_BASE}", which ember.json does not declare)` : "";
    throw new ConfigError(`Unknown environment "${name}". Known: ${Object.keys(envs).join(", ")}${hint}`);
  }
  return { name, config };
}

/**
 * The environment of a command that writes, deletes, downloads data or reveals a secret: with more than one in ember.json it has to be named,
 * so that none does that to production because nothing was said (#1053). `command`: as it was typed, for the message.
 */
export function targetEnv(project: Project, env: string | undefined, command: string): { name: string; config: EnvironmentConfig } {
  const names = Object.keys(project.config.environments);
  if (env === undefined && names.length > 1) throw new ConfigError(`\`ember ${command}\` needs --env: ember.json has more than one environment (${names.join(", ")}). Say which one: ember ${command} --env <name>`);
  return resolveEnv(project, env);
}

/**
 * The shell variable with the admin token of one environment: `EMBER_ADMIN_TOKEN__` + its name upper-cased, `-` as `_` (`preview-feat-x`:
 * `EMBER_ADMIN_TOKEN__PREVIEW_FEAT_X`), as the dashboard names its token of a Worker (`adminTokenKey`). A name has no `_` and no capital of
 * its own (`NAME`), so no two environments share a variable. Asked here, since a command with `--url` may look the name up nowhere else.
 */
export function adminTokenVar(env: string): string {
  if (!NAME.test(env)) throw new ConfigError(`"${env}" is no name of an environment (${NAME}): no admin token is taken for it`);
  return `EMBER_ADMIN_TOKEN__${env.toUpperCase().replaceAll("-", "_")}`;
}

/** The environment whose token goes to where a command asks: `--url` without `--env` names none, whichever one the command takes for the rest. */
export const tokenEnv = (flags: { env?: string | undefined; url?: string | undefined }, env: { name: string }): string | undefined => (flags.url && !flags.env ? undefined : env.name);

/**
 * The admin token of a command: the one given (`--admin-token`), else the environment's own variable, else EMBER_ADMIN_TOKEN. `env`: the
 * environment the command names or takes by itself; none when it acts on `ember dev` or on an address alone. A variable of the environment
 * that is empty (a secret that CI does not have) is an error: the token of another environment must not go there in its place (#1076). One that no
 * header can carry is refused here, since the error of `fetch` prints the whole token.
 */
export function adminTokenOf(env: string | null | undefined, given?: string): string | undefined {
  const token = given ?? shellAdminToken(env);
  if (token !== undefined && /[\r\n\0]/.test(token.trim())) throw new ConfigError("The admin token (--admin-token, EMBER_ADMIN_TOKEN or the environment's own variable) has a line break inside, which no request can carry");
  return token;
}

function shellAdminToken(env: string | null | undefined): string | undefined {
  const own = env ? process.env[adminTokenVar(env)] : undefined;
  if (own === "") throw new ConfigError(`${adminTokenVar(env!)} is set and empty: give it the admin token of "${env}", or unset it to use EMBER_ADMIN_TOKEN`);
  return own ?? process.env.EMBER_ADMIN_TOKEN;
}

/**
 * Ephemeral preview environments (`ember deploy --preview <branch>`): `preview-<slug>`, never declared in ember.json,
 * derived from `environments.preview` (vars, account, auth overrides but its `url`, limits, placement). Every resource
 * name derives from the environment (`ember-<project>-preview-<slug>`: the Worker, its Durable Objects, R2 bucket,
 * queues, indexes), so a preview shares nothing with prod.
 */
export const PREVIEW_BASE = "preview";
export const PREVIEW_PREFIX = "preview-";

/**
 * The longest suffix `ember deploy` appends to `ember-<project>-<env>` for a resource of its own (queues `-files`,
 * `-actions`, `-indexing`, and the partitions `-act-<i>` / `-idx-<i>`, i ≤ 31): a preview's slug leaves room for it, so every derived name fits Cloudflare's 63 characters.
 * (Vectorize indexes and AI Search instances budget their own names; component queues add their install's suffix.)
 */
export const RESOURCE_SUFFIX_MAX = "-indexing".length;

/**
 * The environment `--preview <branch>` deploys: `preview-<slug>`, the slug being the branch lowercased with every run
 * of other characters turned into one `-`. A slug longer than fits (the environment name is at most 40 characters, and
 * the Worker name `ember-<project>-preview-<slug>` plus `RESOURCE_SUFFIX_MAX` at most 63) is cut and ends in 6 hex
 * characters of the branch's sha256, so two long branches with a common prefix stay apart. The same branch always
 * gives the same name; two branches with the same slug (`feat/x`, `feat-x`) give the same one, and share it.
 */
export function previewEnvName(project: string, branch: string): string {
  const raw = branch.trim();
  const slug = raw.toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "");
  if (!slug) throw new ConfigError(`--preview: ${JSON.stringify(branch)} has no letters or digits to name an environment after`);
  const max = Math.min(40 - PREVIEW_PREFIX.length, 63 - RESOURCE_SUFFIX_MAX - workerName(project, PREVIEW_PREFIX).length);
  if (slug.length <= max) return `${PREVIEW_PREFIX}${slug}`;
  // A cut slug is at least one character, "-" and the 6-character hash.
  if (max < 8) throw new ConfigError(`--preview: the project name "${project}" is too long for preview environments (ember-${project}-preview-<slug> and its resources must fit 63 characters): a shorter "project" in ember.json makes room`);
  const hash = createHash("sha256").update(raw).digest("hex").slice(0, 6);
  return `${PREVIEW_PREFIX}${slug.slice(0, max - 7).replace(/-+$/, "")}-${hash}`;
}

/** Whether `name` is a preview environment derived from `environments.preview` (not declared in ember.json). */
export function isDerivedPreview(project: Project, name: string): boolean {
  const envs = project.config.environments;
  return !Object.hasOwn(envs, name) && name.startsWith(PREVIEW_PREFIX) && name.length > PREVIEW_PREFIX.length && NAME.test(name) && !!envs[PREVIEW_BASE];
}

/** An environment's config: declared in ember.json, or derived from `environments.preview` (`preview-<slug>`). */
export function envConfig(project: Project, name: string): EnvironmentConfig | undefined {
  const envs = project.config.environments;
  if (Object.hasOwn(envs, name)) return envs[name];
  return isDerivedPreview(project, name) ? envs[PREVIEW_BASE] : undefined;
}

/**
 * Project `auth` merged with the environment's overrides. A derived preview environment drops `url`: the issuer of
 * one branch's Worker is its own workers.dev address, never the URL the base environment names.
 */
export function authSettings(project: Project, env?: string): AuthSettings {
  const base = project.config.auth ?? {};
  const over = env ? (envConfig(project, env)?.auth ?? {}) : {};
  const merged: AuthSettings = { ...base, ...over };
  if (env && isDerivedPreview(project, env)) delete merged.url;
  return merged;
}

/** Cloudflare settings `ember deploy` manages for an environment (the environment's values over the project's). */
export function workerSettings(project: Project, env: string): { limits?: WorkerLimits; placement?: WorkerPlacement } {
  const e = envConfig(project, env);
  const limits = { ...(project.config.limits ?? {}), ...(e?.limits ?? {}) };
  const placement = e?.placement ?? project.config.placement;
  return { ...(limits.cpuMs !== undefined ? { limits } : {}), ...(placement ? { placement } : {}) };
}

/** Whether an environment's workers.dev address answers only the operators' API (`workersDev`, the environment's value over the project's). */
export function workersDevAdminOnly(project: Project, env: string): boolean {
  return (envConfig(project, env)?.workersDev ?? project.config.workersDev) === "admin";
}

/** `queues.partitions` of an environment (the environment's value over the project's; default 1). */
export function queuePartitions(project: Project, env: string): number {
  return envConfig(project, env)?.queues?.partitions ?? project.config.queues?.partitions ?? 1;
}

/** `ember.json` `directory` contradicts the environment's sticky layout record (catalog §2 "N", §15 row 26). */
export class DirectoryLayoutError extends Error {
  override name = "DirectoryLayoutError";
}

/** An environment's `directory` as ember.json asks it: the environment's keys over the top-level ones (W16). */
export interface ResolvedDirectory {
  /** Unset: not asked (an existing environment keeps its layout; a new one starts `buckets`, #218 slice 8). */
  layout?: "global" | "buckets";
  /** Unset: not asked (32 when the environment becomes bucketed). */
  buckets?: number;
  paidPlan: boolean;
}

export function resolveDirectory(project: Project, env: string): ResolvedDirectory {
  const d = { ...(project.config.directory ?? {}), ...(envConfig(project, env)?.directory ?? {}) };
  return { ...(d.layout ? { layout: d.layout } : {}), ...(d.buckets !== undefined ? { buckets: d.buckets } : {}), paidPlan: d.paidPlan === true };
}

/**
 * ember.json's `directory` against the layout an environment has (catalog §9.1 W7, §9.6 W16): `buckets` asked of a
 * `global` environment is a pending migration (the line to print; never performed by a deploy), and a bucketed
 * environment refuses `global` or another N (`DirectoryLayoutError`, naming the fix). Null: nothing to say.
 */
export function directoryIntent(want: ResolvedDirectory, have: { layout: "global" | "buckets"; n: number | null }, env: string, fix: string): string | null {
  if (have.layout === "global") return want.layout === "buckets" ? `pending migration: run \`ember shards directory migrate --env ${env} --yes\` (ember.json asks the buckets layout; this environment is global)` : null;
  if (want.layout === "global") throw new DirectoryLayoutError(`${env} is bucketed (N = ${have.n}) and ember.json asks the global layout: there is no way back to global. ${fix}`);
  if (have.n !== null && want.buckets !== undefined && want.buckets !== have.n) throw new DirectoryLayoutError(`${env} is bucketed with N = ${have.n} and ember.json asks directory.buckets = ${want.buckets}: N is fixed once bucketed. ${fix}`);
  return null;
}

/** Sets one top-level key of ember.json, keeping the user's key order and the rest of the file as parsed. */
export function writeConfigKey<K extends keyof EmberConfigFile>(project: Project, key: K, value: EmberConfigFile[K]): void {
  const raw = JSON.parse(readFileSync(project.configPath, "utf8")) as Record<string, unknown>;
  raw[key] = value;
  writeFileSync(project.configPath, JSON.stringify(raw, null, 2) + "\n");
  project.config[key] = value;
}
