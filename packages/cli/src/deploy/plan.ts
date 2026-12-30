// Pure deploy planning: metadata (bindings + full `exports` map) and the upload strategy.
//
// Evidence (docs/spikes/remote/RESULTS.md):
// - R1: one multipart PUT with `exports` creates SQLite DO classes and their bindings; `exports` and `migrations`
//   are mutually exclusive (100400); every provisioned class must stay declared (100402).
// - R2: versions must not carry `migrations` (10211); a gradual (multi-version) deployment needs identical
//   `exports` in every version (100405); a version that changes `exports` deploys fine at 100%, but only when no
//   binding names the new class yet: a version whose DO binding references a class `exports` creates is refused
//   (100406, "declared in `exports` but not yet provisioned"; seen 2026-11-09 adding `Auth` to a live Worker). So an
//   exports change goes up as one Script PUT, which provisions the class and deploys it at 100% in one call.

import { createHash } from "node:crypto";
import { cronTriggers } from "@freecorps/ember-server";
import { doClasses } from "../build.ts";
import type { WorkerLimits, WorkerPlacement } from "../config.ts";
import { aiBindings, type AiBinding, type AiResources } from "./ai.ts";
import { isPartitionReserved, partitionBindings, QUEUE_DRAINING_VAR, QUEUE_PARTITIONS_VAR } from "./partitions.ts";

export type ExportEntry =
  | { type: "durable-object"; storage: "sqlite"; state?: "created" }
  | { type: "durable-object"; state: "deleted" };

export type Binding =
  | { type: "durable_object_namespace"; name: string; class_name: string }
  | { type: "plain_text"; name: string; text: string }
  | { type: "version_metadata"; name: string }
  | { type: "r2_bucket"; name: string; bucket_name: string }
  | { type: "queue"; name: string; queue_name: string }
  | { type: "images"; name: string }
  /** Browser Rendering ("Browser Run"): `ctx.browser` (resources.browser). */
  | { type: "browser"; name: string }
  | { type: "secret_text"; name: string; text: string }
  | { type: "d1"; name: string; id: string }
  | { type: "analytics_engine"; name: string; dataset: string }
  | { type: "service"; name: string; service: string; environment?: string }
  /** Workers Rate Limiting binding (asked for by a component, e.g. rateLimit's `binding` config). */
  | { type: "ratelimit"; name: string; namespace_id: string; simple: { limit: number; period: number } }
  /** Email Service / Email Routing send binding (asked for by a component, e.g. the email component). */
  | { type: "send_email"; name: string; destination_address?: string; allowed_destination_addresses?: string[]; allowed_sender_addresses?: string[] }
  | AiBinding;

export interface WorkerObservability {
  enabled: boolean;
  head_sampling_rate?: number;
}

/** `limits` of an upload. Ember manages `cpu_ms`; `subrequests` is only ever one set outside ember.json, sent back. */
export interface UploadLimits {
  cpu_ms?: number;
  subrequests?: number;
}

/** `placement` of an upload: `{ mode: "smart" }` from ember.json, or a placement hint set outside it, sent back. */
export interface UploadPlacement {
  mode?: string;
  region?: string;
  hostname?: string;
  host?: string;
  target?: unknown[];
}

/** `observability` as Cloudflare keeps it: `enabled` and `head_sampling_rate` are short for `logs`'s; the rest is set outside ember.json. */
export interface FullObservability {
  enabled?: boolean;
  head_sampling_rate?: number | null;
  logs?: { enabled?: boolean; head_sampling_rate?: number | null } | null;
  traces?: object | null;
}

export interface WorkerMetadata {
  main_module: string;
  compatibility_date: string;
  compatibility_flags: string[];
  bindings: Binding[];
  exports: Record<string, ExportEntry>;
  /**
   * Workers Logs: on, or off; `head_sampling_rate` (0..1) keeps that fraction of invocations' logs. A setting of the
   * script, not of a version: only a Script PUT applies it, so beside a version upload it is patched (`script-settings`).
   */
  observability: WorkerObservability | FullObservability;
  /** Binding types carried over from the previous version (secrets set with `ember env set` / `ember keys rotate`). */
  keep_bindings: string[];
  annotations?: Record<string, string>;
  /**
   * ember.json `limits` / `placement`, over what the Worker already has. They belong to a version, which inherits
   * neither: one uploaded without them runs with Cloudflare's defaults. So every upload carries them.
   */
  limits?: UploadLimits;
  placement?: UploadPlacement;
}

export interface CurrentState {
  exists: boolean;
  /** DO classes with a provisioned namespace for this script. */
  provisionedClasses: string[];
  /** Versions of the active deployment (empty when the script does not exist). */
  activeVersions: Array<{ version_id: string; percentage: number }>;
  /** Names of the Worker's secrets (values are never readable). Kept across uploads by `keep_bindings`. */
  secrets?: string[];
  /** The id of the Worker's `Shard` Durable Object namespace (catalog §7.3, m4); null when not listed. */
  shardNamespace?: string | null;
  /** Why the lists above may be short (more namespaces than one answer holds, an answer without its list): what they lack proves nothing. */
  unlisted?: string;
  /**
   * The Worker's workers.dev route (`GET .../subdomain`); absent when not read (no Worker, a read that failed): the
   * deploy then sets it as always.
   */
  subdomain?: { enabled: boolean; previews_enabled: boolean };
  /**
   * The Worker's settings (`GET .../settings`: the latest uploaded version's `limits` and `placement`, the script's
   * `observability`, `logpush` and `tail_consumers`); a field that is absent is not set. All absent: they could not be read (the deploy applies
   * ember.json's).
   */
  settings?: { limits?: UploadLimits; placement?: UploadPlacement; observability?: FullObservability; logpush?: true; tail_consumers?: unknown[] };
}

export interface MetadataInput {
  project: string;
  env: string;
  compatibilityDate: string;
  compatibilityFlags?: string[];
  locationHint?: string;
  vars?: Record<string, string>;
  /**
   * Optional resources. `files`: R2 bucket `ember-<project>-<env>` as EMBER_FILES (provisioned by the deploy with its
   * queue and event notifications, PLAN §7); `images`: the Images binding as EMBER_IMAGES (thumbnails); `actions`:
   * queue `ember-<project>-<env>-actions` as EMBER_ACTIONS (created with its consumer by the deploy, deploy/partitions.ts).
   */
  resources?: { files?: boolean; actions?: boolean; images?: boolean; browser?: boolean };
  /**
   * ember.json `queues.partitions` (default 1). Above 1: EMBER_ACTIONS_<i> (with `resources.actions`) and
   * EMBER_INDEXING_<i> (with an indexing queue) for 1 ≤ i < P, and the var EMBER_QUEUE_PARTITIONS.
   */
  queuePartitions?: number;
  /**
   * Removed partition queues still there (deploy/partitions.ts), as their suffixes (`act-2,idx-1`): the var
   * EMBER_QUEUE_DRAINING, so the next deploy looks for them even when it manages no queue any more.
   */
  queueDraining?: string;
  /**
   * `.replicated()` tables' layout (deploy/replicas.ts, D-73): the R2 bucket `ember-<project>-<env>-replicas` as
   * EMBER_REPLICAS and the var EMBER_REPLICAS_LAYOUT (`pull`, or `migrating` for `ember replicas migrate`'s step 4).
   */
  replicas?: "pull" | "migrating";
  /** Cloudflare account (R2 S3 endpoint for presigned URLs). */
  accountId?: string;
  /** Uploaded as `secret_text` bindings (e.g. EMBER_ADMIN_TOKEN); redacted when the plan is printed. */
  secrets?: Record<string, string>;
  provisionedClasses: string[];
  /** The project's own `Auth` DO (ember/auth.config.ts): `Auth` export + `AUTH` binding, `nodejs_compat`. */
  auth?: boolean;
  /** Account registry D1 id: bound as EMBER_REGISTRY (shards report to the catalog). */
  registryId?: string;
  /** Analytics Engine dataset bound as EMBER_METRICS (+ EMBER_METRICS_SAMPLE when sampling). */
  metrics?: { dataset: string; sample?: number };
  /** External indexes (deploy/ai.ts): Vectorize / AI Search / Workers AI / indexing queue bindings. */
  aiIndexes?: AiResources;
  /** Bindings installed components asked for (`componentBindings`). */
  componentBindings?: Binding[];
  /** Workers Logs (ember.json `observability`, `workerObservability`). Default: on, every invocation. */
  observability?: WorkerObservability;
  /** The build has chunks besides `index.js` (`WorkerBuild.modules`): see `workerCompatibilityFlags`. */
  splitModules?: boolean;
  /** ember.json `limits` (`workerSettings`). */
  limits?: WorkerLimits;
  /** ember.json `placement`. */
  placement?: WorkerPlacement;
  /** What the Worker has now: the `limits`, `placement` and traces that ember.json does not set are sent back as they are. */
  settings?: CurrentState["settings"];
}

type ComponentsLike = Record<
  string,
  {
    bindings?: Array<{ type: string; name: string; limit?: number; period?: number; dataset?: string; destination_address?: string; allowed_destination_addresses?: string[]; allowed_sender_addresses?: string[] }>;
  }
>;

/**
 * Marks the Worker `ember dev` runs (`LOCAL_DEV_VAR` of `@freecorps/ember-auth`): Better Auth's rate limiter defaults
 * to off there. Only `startLocal` (`local.ts`) sets it: no deploy binding carries it, `ember deploy` refuses it in
 * `ember.json` `vars`, and `ember env` refuses every `EMBER_*` name. `EMBER_ENV` is not the signal: `ember deploy --env
 * local` sets it too.
 */
export const LOCAL_DEV_VAR = "EMBER_LOCAL_DEV";
/** What it does to a Worker that is not local, for the refusals (`isLocalDev` in the runtime has the uses). */
export const LOCAL_DEV_EFFECT = "it turns Better Auth's rate limiter off, signs ctx.tokens with a key anybody can read in Ember's source, and lets a shard catalog whose storage was lost pass as a new one";

/** The host name on which the Worker answers only the operators' API (runtime `admin-host.ts`), sent with `workersDev: "admin"`. */
export const ADMIN_HOST_VAR = "EMBER_ADMIN_HOST";

/**
 * Binding names the deploy itself adds (`buildMetadata`, the AI resources): a component may not ask for one, or the
 * Worker would get two bindings of that name (the runtime would read the component's as the platform's, or the
 * upload would fail late). `EMBER_AI` is shared on purpose (`{ type: "ai" }`).
 */
const PLATFORM_BINDINGS = new Set([
  ...doClasses(true).map((d) => d.binding),
  "EMBER_ENV",
  "EMBER_PROJECT",
  "EMBER_LOCATION_HINT",
  "EMBER_VERSION",
  "EMBER_FILES",
  "EMBER_R2_BUCKET",
  "EMBER_R2_ACCOUNT_ID",
  "EMBER_IMAGES",
  "EMBER_BROWSER",
  "EMBER_REGISTRY",
  "EMBER_METRICS",
  "EMBER_METRICS_SAMPLE",
  "EMBER_ACTIONS",
  "EMBER_INDEXING",
  QUEUE_PARTITIONS_VAR,
  QUEUE_DRAINING_VAR,
  LOCAL_DEV_VAR,
  ADMIN_HOST_VAR,
  "EMBER_REPLICAS",
  "EMBER_REPLICAS_LAYOUT",
]);
const PLATFORM_PREFIXES = ["EMBER_VEC__", "EMBER_AIS__"];

/**
 * Bindings that installed components declared in the composed manifest (`manifest.components[*].bindings`).
 * Rate Limiting: `namespace_id` is derived from `ember-<project>-<env>/<binding>` (stable across deploys,
 * distinct per environment; two bindings with the same id would share counters per location).
 */
export function componentBindings(components: ComponentsLike | undefined, project: string, env: string): Binding[] {
  const out: Binding[] = [];
  const seen = new Set<string>();
  for (const [key, c] of Object.entries(components ?? {})) {
    for (const b of c.bindings ?? []) {
      if (b.type === "ai") {
        // One Workers AI binding per Worker: installs (and a vectorIndex with embed) share EMBER_AI.
        if (b.name !== "EMBER_AI") throw new Error(`Component ${key}: the Workers AI binding must be named EMBER_AI`);
        if (!out.some((x) => x.type === "ai")) out.push({ type: "ai", name: "EMBER_AI" });
        continue;
      }
      // EMBER_AI is the Workers AI binding every install shares: no other binding may take the name.
      if (b.name === "EMBER_AI") throw new Error(`Component ${key}: EMBER_AI is reserved for the Workers AI binding ({ type: "ai" })`);
      if (b.name === "EMBER_METRICS") throw new Error(`Component ${key}: EMBER_METRICS is reserved for Ember's metrics dataset`);
      if (PLATFORM_BINDINGS.has(b.name) || PLATFORM_PREFIXES.some((p) => b.name.startsWith(p)) || isPartitionReserved(b.name)) {
        throw new Error(`Component ${key}: the binding name ${b.name} is reserved (ember deploy adds a platform binding with that name)`);
      }
      if (seen.has(b.name)) throw new Error(`Components ask for the binding ${b.name} twice (component ${key})`);
      seen.add(b.name);
      if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(b.name)) throw new Error(`Component ${key}: invalid binding name ${b.name}`);
      if (b.type === "send_email") {
        out.push({
          type: "send_email",
          name: b.name,
          ...(b.destination_address ? { destination_address: b.destination_address } : {}),
          ...(b.allowed_destination_addresses?.length ? { allowed_destination_addresses: b.allowed_destination_addresses } : {}),
          ...(b.allowed_sender_addresses?.length ? { allowed_sender_addresses: b.allowed_sender_addresses } : {}),
        });
        continue;
      }
      if (b.type === "analytics_engine") {
        if (!b.dataset || !/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(b.dataset)) throw new Error(`Component ${key}: analytics_engine ${b.name} needs a dataset name ([A-Za-z_][A-Za-z0-9_]*)`);
        out.push({ type: "analytics_engine", name: b.name, dataset: b.dataset });
        continue;
      }
      if (b.type !== "ratelimit") throw new Error(`Component ${key}: unknown binding type ${b.type}`);
      if (b.period !== 10 && b.period !== 60) throw new Error(`Component ${key}: ratelimit ${b.name} period must be 10 or 60 seconds`);
      if (!Number.isInteger(b.limit) || b.limit! <= 0) throw new Error(`Component ${key}: ratelimit ${b.name} limit must be a positive integer`);
      out.push({ type: "ratelimit", name: b.name, namespace_id: rateLimitNamespace(project, env, b.name), simple: { limit: b.limit!, period: b.period } });
    }
  }
  return out;
}

/** A positive 31-bit integer (as a string, like the API stores it) from the binding's identity. */
export function rateLimitNamespace(project: string, env: string, binding: string): string {
  const h = createHash("sha256").update(`ember-${project}-${env}/${binding}`).digest();
  return String((h.readUInt32BE(0) & 0x7fffffff) || 1);
}

export const DEFAULT_METRICS_DATASET = "ember_metrics";

/**
 * Full `exports` map: every Ember DO class, `state: "created"` for classes not provisioned yet and the live form
 * otherwise. Provisioned classes that Ember no longer exports are refused (deleting one drops its data).
 */
export function desiredExports(provisioned: Iterable<string>, auth = false): { exports: Record<string, ExportEntry>; created: string[] } {
  const prov = new Set(provisioned);
  const exports: Record<string, ExportEntry> = {};
  const created: string[] = [];
  for (const { className } of doClasses(auth)) {
    if (prov.has(className)) exports[className] = { type: "durable-object", storage: "sqlite" };
    else {
      exports[className] = { type: "durable-object", storage: "sqlite", state: "created" };
      created.push(className);
    }
    prov.delete(className);
  }
  if (prov.size)
    throw new Error(
      `The Worker has Durable Object classes Ember does not export: ${[...prov].join(", ")}. ` +
        "Deleting a class deletes its data; remove it by hand (exports tombstone) if that is intended.",
    );
  return { exports, created };
}

/**
 * ember.json `observability` as the Worker's metadata: absent or `true` = Workers Logs on for every invocation (the
 * default, as before), `false` = off, `{ enabled?, head_sampling_rate? }` = on (unless `enabled: false`) keeping that
 * fraction of invocations.
 */
export function workerObservability(o: boolean | { enabled?: boolean; head_sampling_rate?: number } | undefined): WorkerObservability {
  if (o === undefined || o === true) return { enabled: true };
  if (o === false) return { enabled: false };
  const enabled = o.enabled !== false;
  return { enabled, ...(enabled && o.head_sampling_rate !== undefined ? { head_sampling_rate: o.head_sampling_rate } : {}) };
}

/** The compatibility date from which Workers use the new module registry by default (no flag needed). */
export const NEW_MODULE_REGISTRY_DEFAULT_DATE = "2026-11-17";

/**
 * The Worker's compatibility flags: ember.json `compatibilityFlags` (default `["nodejs_compat"]`), plus
 * - `nodejs_compat` with the project's own auth: Better Auth needs node:async_hooks & co. in the Auth DO (unless
 *   `nodejs_compat_v2` is there, which is the same);
 * - `nodejs_als` when neither it nor `nodejs_compat` / `nodejs_compat_v2` is there: the runtime counts singleton RPCs per operation with
 *   AsyncLocalStorage (PLAN D16, runtime singletons.ts; without it that count is off, nothing fails);
 * - `new_module_registry` for a split build (`splitModules`: chunks besides `index.js`) with a compatibility date
 *   before 2026-11-17 (later dates have it by default). The legacy registry compiles every uploaded module when an
 *   isolate starts, chunks included; the new one compiles a module when it is first imported, so the chunks behind
 *   `import()` (Better Auth, admin endpoints, restore, `ctx.browser`...) cost nothing to an isolate that never reaches
 *   them. https://developers.cloudflare.com/workers/configuration/compatibility-flags/ ("New module registry"),
 *   https://blog.cloudflare.com/workers-module-registry-nodejs/. `legacy_module_registry` in ember.json opts out.
 */
/**
 * `YYYY-MM-DD` (zero-padded, a real calendar day) as a UTC day number, so dates compare as dates. ember.json is
 * validated to that form already (config.ts); this keeps a caller that skipped validation from being compared as a
 * string ("2026-11-7" > "2026-11-17") and silently losing a flag.
 */
export function compatibilityDay(date: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(date);
  const t = m ? Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) : NaN;
  if (!m || new Date(t).getUTCDate() !== Number(m[3]) || new Date(t).getUTCMonth() !== Number(m[2]) - 1)
    throw new Error(`compatibilityDate must be YYYY-MM-DD (zero-padded), got ${JSON.stringify(date)}`);
  return t / 86_400_000;
}

export function workerCompatibilityFlags(i: { compatibilityDate: string; compatibilityFlags?: string[]; auth?: boolean; splitModules?: boolean }): string[] {
  const flags = [...(i.compatibilityFlags ?? ["nodejs_compat"])];
  // `nodejs_compat_v2` is nodejs_compat (and AsyncLocalStorage) under its older explicit name.
  const nodeCompat = () => flags.includes("nodejs_compat") || flags.includes("nodejs_compat_v2");
  if (i.auth && !nodeCompat()) flags.push("nodejs_compat");
  if (!nodeCompat() && !flags.includes("nodejs_als")) flags.push("nodejs_als");
  const registryChosen = flags.includes("new_module_registry") || flags.includes("legacy_module_registry");
  if (i.splitModules && !registryChosen && compatibilityDay(i.compatibilityDate) < compatibilityDay(NEW_MODULE_REGISTRY_DEFAULT_DATE)) flags.push("new_module_registry");
  return flags;
}

export function buildMetadata(i: MetadataInput): { metadata: WorkerMetadata; createdClasses: string[] } {
  const { exports, created } = desiredExports(i.provisionedClasses, !!i.auth);
  const prefix = `ember-${i.project}-${i.env}`;
  const bindings: Binding[] = [
    ...doClasses(!!i.auth).map((d): Binding => ({ type: "durable_object_namespace", name: d.binding, class_name: d.className })),
    { type: "plain_text", name: "EMBER_ENV", text: i.env },
    { type: "plain_text", name: "EMBER_PROJECT", text: i.project },
    ...(i.locationHint ? [{ type: "plain_text", name: "EMBER_LOCATION_HINT", text: i.locationHint } as Binding] : []),
    ...Object.entries(i.vars ?? {}).map(([name, text]): Binding => ({ type: "plain_text", name, text })),
    { type: "version_metadata", name: "EMBER_VERSION" },
    ...Object.entries(i.secrets ?? {}).map(([name, text]): Binding => ({ type: "secret_text", name, text })),
  ];
  if (i.resources?.files) {
    bindings.push({ type: "r2_bucket", name: "EMBER_FILES", bucket_name: prefix });
    bindings.push({ type: "plain_text", name: "EMBER_R2_BUCKET", text: prefix });
    if (i.accountId) bindings.push({ type: "plain_text", name: "EMBER_R2_ACCOUNT_ID", text: i.accountId });
  }
  if (i.resources?.images) bindings.push({ type: "images", name: "EMBER_IMAGES" });
  if (i.resources?.browser) bindings.push({ type: "browser", name: "EMBER_BROWSER" });
  if (i.registryId) bindings.push({ type: "d1", name: "EMBER_REGISTRY", id: i.registryId });
  if (i.metrics) {
    bindings.push({ type: "analytics_engine", name: "EMBER_METRICS", dataset: i.metrics.dataset });
    if (i.metrics.sample !== undefined && i.metrics.sample < 1) bindings.push({ type: "plain_text", name: "EMBER_METRICS_SAMPLE", text: String(i.metrics.sample) });
  }
  if (i.resources?.actions) bindings.push({ type: "queue", name: "EMBER_ACTIONS", queue_name: `${prefix}-actions` });
  if (i.aiIndexes) bindings.push(...aiBindings(i.aiIndexes));
  if ((i.queuePartitions ?? 1) > 1) bindings.push(...partitionBindings({ partitions: i.queuePartitions!, actions: !!i.resources?.actions, indexing: !!i.aiIndexes?.queue }, i.project, i.env));
  if (i.queueDraining) bindings.push({ type: "plain_text", name: QUEUE_DRAINING_VAR, text: i.queueDraining });
  if (i.replicas) {
    bindings.push({ type: "r2_bucket", name: "EMBER_REPLICAS", bucket_name: `${prefix}-replicas` });
    bindings.push({ type: "plain_text", name: "EMBER_REPLICAS_LAYOUT", text: i.replicas });
  }
  if (i.componentBindings) bindings.push(...i.componentBindings.filter((b) => b.type !== "ai" || !bindings.some((x) => x.type === "ai")));
  const limits: UploadLimits = { ...i.settings?.limits, ...(i.limits?.cpuMs !== undefined ? { cpu_ms: i.limits.cpuMs } : {}) };
  const placement: UploadPlacement | undefined = i.placement ? { mode: i.placement } : i.settings?.placement;
  const metadata: WorkerMetadata = {
    main_module: "index.js",
    compatibility_date: i.compatibilityDate,
    compatibility_flags: workerCompatibilityFlags(i),
    bindings,
    exports,
    observability: withLogs(i.observability ?? { enabled: true }, i.settings?.observability),
    keep_bindings: ["secret_text", "secret_key"],
    ...(Object.keys(limits).length ? { limits } : {}),
    ...(placement ? { placement } : {}),
  };
  return { metadata, createdClasses: created };
}

/**
 * What ember.json's `limits` / `placement` would change on the Worker (`["limits.cpu_ms 30000 → 50"]`); empty when
 * the Worker already has them (or ember.json manages neither). Unknown current settings count as changes.
 */
export function settingsChanges(metadata: Pick<WorkerMetadata, "limits" | "placement">, current: Pick<CurrentState, "settings">): string[] {
  const out: string[] = [];
  const now = current.settings;
  const show = (x: number | string | null | undefined) => (!now ? "unknown" : x === null || x === undefined ? "unset" : String(x));
  if (metadata.limits?.cpu_ms !== undefined && now?.limits?.cpu_ms !== metadata.limits.cpu_ms) out.push(`limits.cpu_ms ${show(now?.limits?.cpu_ms)} → ${metadata.limits.cpu_ms}`);
  const placed = now?.placement && placementName(now.placement);
  if (metadata.placement && placed !== placementName(metadata.placement)) out.push(`placement ${show(placed)} → ${placementName(metadata.placement)}`);
  return out;
}

/** A placement in one word, or as JSON when it is a hint. */
export const placementName = (p: UploadPlacement): string => (p.mode && Object.keys(p).length === 1 ? p.mode : JSON.stringify(p));

/**
 * ember.json's `observability` over what the Worker has, for an API that may replace the whole object: the traces and
 * the rest of `logs` stay. `logs` gets the two fields too, as they are what the short ones stand for.
 */
function withLogs(want: WorkerObservability, now: FullObservability | undefined): WorkerObservability | FullObservability {
  if (!now) return want;
  const { enabled: _e, head_sampling_rate: _r, logs, ...rest } = now;
  const fields = want.enabled ? { enabled: true, head_sampling_rate: want.head_sampling_rate ?? 1 } : { enabled: false };
  return { ...rest, ...fields, ...(logs ? { logs: { ...logs, ...fields } } : {}) };
}

/** Whether a Worker logs, and which fraction of its invocations: a Worker with everything off has no `observability`. */
const logsOf = (o: FullObservability = {}) => ({ on: o.logs?.enabled ?? o.enabled ?? false, rate: o.logs?.head_sampling_rate ?? o.head_sampling_rate ?? 1 });

/** Whether the Worker's logs are not as ember.json says, or not known (`metadata.observability` is what to patch then). */
export function logsDiffer(want: WorkerMetadata["observability"], now: CurrentState["settings"]): boolean {
  const w = logsOf(want), has = logsOf(now?.observability);
  return !now || has.on !== w.on || (w.on && has.rate !== w.rate);
}

/** The metadata with secret values replaced (for printing). */
export function redactMetadata(m: WorkerMetadata): WorkerMetadata {
  return { ...m, bindings: m.bindings.map((b) => (b.type === "secret_text" ? { ...b, text: "<redacted>" } : b)) };
}

export type Strategy =
  /** Script does not exist: one Script PUT creates it, its DO classes and deploys at 100% (R1). */
  | "create"
  /** `exports` change (new class): version upload, then a 100% deployment (R2). */
  | "exports-change"
  /** Code-only: version upload, then a 100% or percentage deployment (R2: DO ids stick to one version). */
  | "code-only"
  /**
   * `limits` / `placement` change: one Script PUT deploys them with the code at 100%, never beside a version that has
   * the old ones. A redeploy whose Worker already has them is code-only, and its version carries them again.
   */
  | "settings-change";

export type Step =
  | { kind: "upload-script"; method: "PUT"; path: string }
  | { kind: "upload-version"; method: "POST"; path: string }
  | { kind: "deploy"; method: "POST"; path: string; versions: Array<{ version_id: string; percentage: number }> }
  /** `observability` changed beside a version upload, which does not apply it. */
  | { kind: "script-settings"; method: "PATCH"; path: string; body: { observability: WorkerMetadata["observability"] } }
  | { kind: "schedules"; method: "PUT"; path: string; body: Array<{ cron: string }> }
  | { kind: "subdomain"; method: "POST"; path: string; body: { enabled: true; previews_enabled: false } }
  /** After the deploy: GET <url>/api/auth/jwks and store it as the EMBER_AUTH_JWKS secret (first verifies need no DO call). */
  | { kind: "auth-jwks"; method: "PUT"; path: string }
  /** Before the upload: R2 bucket (+ CORS, lifecycle) and the files queue, idempotently (deploy/files.ts). */
  | { kind: "files-resources"; bucket: string; queue: string }
  /** After the upload: the Worker consumes the files queue; R2 object-create events under f/ and t/ go to it. */
  | { kind: "files-wire"; bucket: string; queue: string }
  /** Before the upload: Vectorize indexes (+ metadata indexes), AI Search instances, the indexing queue. */
  | { kind: "ai-resources"; names: string[] }
  /** After the upload: the Worker consumes the indexing queue. */
  | { kind: "ai-wire"; queue: string }
  /** After the deploy: delete this env's Vectorize indexes / AI Search instances / queue the schema no longer uses. */
  | { kind: "ai-prune" }
  /** Before the upload: the queues components own (`ember-<project>-<env>-<install>-<name>`). */
  | { kind: "component-queues"; queues: string[] }
  /** After the upload: the Worker consumes them. */
  | { kind: "component-queues-wire"; queues: string[] }
  /** After the deploy: delete component queues a previous deploy created that the app no longer declares. */
  | { kind: "component-queues-prune"; queues: string[] }
  /**
   * Before the upload: create the missing actions queue(s) and indexing partitions (deploy/partitions.ts; the
   * account's queue limit and the partitions' consumers were checked by the scan before the metadata was built);
   * `queues` = the desired ones.
   */
  | { kind: "queue-partitions"; partitions: number; queues: string[] }
  /** After the upload: the Worker consumes them (and the removed partitions still draining). */
  | { kind: "queue-partitions-wire" }
  /**
   * After the deploy: delete removed partitions no active version binds, once the live deployment is an hour old and
   * the Queues API reports them empty.
   */
  | { kind: "queue-partitions-prune" }
  | { kind: "registry"; note: string };

export interface DeployPlan {
  worker: string;
  strategy: Strategy;
  createdClasses: string[];
  metadata: WorkerMetadata;
  steps: Step[];
  warnings: string[];
  /** `settingsChanges`: what this deploy changes in `limits` / `placement` (empty: nothing). */
  settings: string[];
}

/** Placeholder for the version id returned by the upload step. */
export const NEW_VERSION = "$NEW_VERSION";

export function planDeploy(input: {
  worker: string;
  current: CurrentState;
  metadata: WorkerMetadata;
  createdClasses: string[];
  hasCrons: boolean;
  /** The manifest's crons: the Cron Trigger is derived from them (`cronTriggers`); absent, every minute. */
  crons?: ReadonlyArray<{ schedule: string; tz?: string }>;
  /** Start of the DST window `cronTriggers` looks at (tests). Default now. */
  now?: number;
  /** Percentage (1–99) of traffic for the new version; code-only deploys only. */
  gradual?: number;
  /** ember.json has `observability`: a code-only deploy applies it too. Without the key it leaves the Worker's. */
  managesLogs?: boolean;
  /** Embed the Auth DO's JWKS as a secret after deploying (local auth, secret not set yet). */
  authJwks?: boolean;
  /** Provision and wire the files bucket/queue (`resources.files`). */
  files?: { bucket: string; queue: string };
  /** External index resources (deploy/ai.ts). */
  ai?: AiResources;
  /** Look for (and delete) external index resources the schema no longer uses. */
  aiPrune?: boolean;
  /** Component queues: the ones the app declares now, and the ones a previous deploy created that are gone. */
  componentQueues?: { current: string[]; stale: string[] };
  /** Action / indexing partition queues (deploy/partitions.ts): P and the desired queue names. */
  queuePartitions?: { partitions: number; queues: string[] };
}): DeployPlan {
  const { worker, current, metadata, createdClasses } = input;
  const base = `/workers/scripts/${worker}`;
  const warnings: string[] = [];
  const steps: Step[] = [];
  // A new Worker's Script PUT carries every setting: nothing "changes" then.
  const settings = current.exists ? settingsChanges(metadata, current) : [];
  const qp = input.queuePartitions;
  if (qp) steps.push({ kind: "queue-partitions", ...qp });
  if (input.files) steps.push({ kind: "files-resources", ...input.files });
  const ai = input.ai;
  if (ai && (ai.vectorize.length || ai.aiSearch.length)) {
    steps.push({ kind: "ai-resources", names: [...ai.vectorize.map((v) => v.name), ...ai.aiSearch.map((a) => a.name), ...(ai.queue ? [ai.queue] : [])] });
  }
  const cq = input.componentQueues;
  if (cq?.current.length) steps.push({ kind: "component-queues", queues: cq.current });
  let strategy: Strategy;
  if (!current.exists) {
    strategy = "create";
    steps.push({ kind: "upload-script", method: "PUT", path: base });
    if (input.gradual !== undefined) warnings.push("--gradual ignored: first deploy goes to 100%.");
  } else {
    strategy = createdClasses.length ? "exports-change" : settings.length ? "settings-change" : "code-only";
    if (strategy === "exports-change") {
      // One Script PUT: provisions the new classes and deploys at 100% (a version referencing them is refused, 100406).
      steps.push({ kind: "upload-script", method: "PUT", path: base });
      if (input.gradual !== undefined && input.gradual < 100) warnings.push(`--gradual ignored: exports change (${createdClasses.join(", ")}) must deploy at 100% (R2, error 100405).`);
    } else if (strategy === "settings-change") {
      // A Script PUT deploys at 100%: no two versions with different limits or placement share the traffic.
      steps.push({ kind: "upload-script", method: "PUT", path: base });
      if (input.gradual !== undefined && input.gradual < 100) warnings.push(`--gradual ignored: ${settings.join(", ")} goes up with the code as one Script PUT, at 100%.`);
    } else {
      steps.push({ kind: "upload-version", method: "POST", path: `${base}/versions` });
      let versions = [{ version_id: NEW_VERSION, percentage: 100 }];
      if (input.gradual !== undefined && input.gradual < 100) {
        const old = current.activeVersions.length === 1 ? current.activeVersions[0] : undefined;
        if (!old) warnings.push("--gradual ignored: the active deployment already splits traffic; promote it first.");
        else versions = [{ version_id: NEW_VERSION, percentage: input.gradual }, { version_id: old.version_id, percentage: 100 - input.gradual }];
      }
      steps.push({ kind: "deploy", method: "POST", path: `${base}/deployments`, versions });
      if (input.managesLogs && logsDiffer(metadata.observability, current.settings)) {
        // The rate is always named: a patch without it may keep the old one.
        const observability = { ...(metadata.observability.enabled ? { head_sampling_rate: 1 } : {}), ...metadata.observability };
        steps.push({ kind: "script-settings", method: "PATCH", path: `${base}/script-settings`, body: { observability } });
      }
    }
  }
  // One Cron Trigger drives the System DO, which evaluates crons.ts per time zone (PLAN D10): only on the minutes some
  // cron may match (and the catch-up heartbeats of the 60-minute window after them), not every minute (43,200 invocations a month).
  let schedules: Array<{ cron: string }> = [];
  if (input.hasCrons) {
    const t = input.crons?.length ? cronTriggers(input.crons, input.now !== undefined ? { now: input.now } : {}) : { triggers: ["* * * * *"], warnings: [] };
    warnings.push(...t.warnings);
    schedules = t.triggers.map((cron) => ({ cron }));
  }
  steps.push({ kind: "schedules", method: "PUT", path: `${base}/schedules`, body: schedules });
  steps.push({ kind: "subdomain", method: "POST", path: `${base}/subdomain`, body: { enabled: true, previews_enabled: false } });
  if (input.files) steps.push({ kind: "files-wire", ...input.files });
  if (ai?.queue) steps.push({ kind: "ai-wire", queue: ai.queue });
  if (input.aiPrune) steps.push({ kind: "ai-prune" });
  if (cq?.current.length) steps.push({ kind: "component-queues-wire", queues: cq.current });
  if (cq?.stale.length) steps.push({ kind: "component-queues-prune", queues: cq.stale });
  if (qp) steps.push({ kind: "queue-partitions-wire" }, { kind: "queue-partitions-prune" });
  if (input.authJwks) steps.push({ kind: "auth-jwks", method: "PUT", path: `${base}/secrets` });
  steps.push({ kind: "registry", note: "record the deployment in the account registry (D1 ember-registry)" });
  return { worker, strategy, createdClasses, metadata, steps, warnings, settings };
}
