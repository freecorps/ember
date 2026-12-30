// Local runtime: the bundled Worker in Miniflare (workerd), SQLite-backed DOs persisted under .ember/.

import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { convertV4MiniflareOptions, Miniflare, type MiniflareOptions } from "miniflare";
import { doClasses, runtimeVersion, type WorkerBuild } from "./build.ts";
import type { Project } from "./config.ts";
import { LOCAL_DEV_VAR, workerCompatibilityFlags } from "./deploy/plan.ts";
import type { RemoteBindings } from "./remote.ts";

export interface LocalOptions {
  port?: number;
  host?: string;
  /** Persist DO storage under `.ember/state` (default true). false = in-memory. */
  persist?: boolean;
  /** Extra plain-text vars. */
  vars?: Record<string, string>;
  /** The replicated tables' pull layout (#220): a local `EMBER_REPLICAS` bucket and `EMBER_REPLICAS_LAYOUT=pull`, as a new environment's deploy binds them. */
  replicas?: boolean;
  /** `manifest.components` of the composed app: component queues, `send_email`, `analytics_engine` and `ratelimit` bindings run locally too. */
  components?: Record<string, { queues?: Array<{ queue: string; binding: string }>; bindings?: Array<{ type: string; name: string } & Record<string, unknown>> }>;
  /** `ember dev --remote`: bindings proxied to real Cloudflare resources (remote.ts). */
  remote?: RemoteBindings;
  /**
   * `ember dev --dashboard`: a local D1 bound as EMBER_REGISTRY (the shard catalog the runtime reports to, and the
   * local dashboard's registry and audit log).
   */
  registry?: boolean;
  /** `EMBER_DIR_LAYOUT` of a bucketed local state (dev-directory.ts), a binding: `.dev.vars` drops `EMBER_*` names. */
  directory?: string;
}

/** The local D1 of `ember dev --dashboard` (binding → database id). */
export const DEV_REGISTRY_D1 = { EMBER_REGISTRY: "ember-dev-registry" };

/** Local queues, send_email, Analytics Engine and Rate Limiting bindings that installed components declared (hooks, PLAN §12). */
function componentLocal(project: string, components: LocalOptions["components"]) {
  const producers: Record<string, string> = {};
  const consumers: string[] = [];
  const sendEmail: Array<{ name: string } & Record<string, unknown>> = [];
  const analytics: Record<string, { dataset: string }> = {};
  const ratelimits: Record<string, { namespace_id: string; simple: { limit: number; period: 10 | 60 } }> = {};
  for (const c of Object.values(components ?? {})) {
    for (const q of c.queues ?? []) {
      const name = `ember-${project}-local-${q.queue}`;
      producers[q.binding] = name;
      consumers.push(name);
    }
    // Miniflare simulates send_email: messages are logged and written under its temp dir (no real mail).
    for (const b of c.bindings ?? []) {
      if (b.type === "send_email") sendEmail.push({ ...(Object.fromEntries(Object.entries(b).filter(([k]) => k !== "type"))), name: b.name });
      // Analytics Engine datasets (the analytics component): Miniflare accepts the writes and keeps nothing.
      if (b.type === "analytics_engine" && typeof b.dataset === "string") analytics[b.name] = { dataset: b.dataset };
      // The rateLimit component's binding (`edgeLimit`): Miniflare counts in memory.
      if (b.type === "ratelimit") ratelimits[b.name] = { namespace_id: b.name, simple: { limit: b.limit as number, period: b.period as 10 | 60 } };
    }
  }
  return {
    ...(consumers.length ? { queueProducers: producers, queueConsumers: consumers } : {}),
    // The shapes come from the component's own `bindings` (validated by componentBindings at deploy).
    ...(sendEmail.length ? { email: { send_email: sendEmail as never } } : {}),
    ...(Object.keys(analytics).length ? { analyticsEngineDatasets: analytics } : {}),
    ...(Object.keys(ratelimits).length ? { ratelimits } : {}),
  };
}

/** Miniflare (v4 shape) options for the remote bindings: each carries the proxy session's connection string. */
export function remoteBindingOptions(r: RemoteBindings): Record<string, unknown> {
  const remoteProxyConnectionString = r.connection;
  const map = (m: Record<string, string>, key: string) => Object.fromEntries(Object.entries(m).map(([b, name]) => [b, { [key]: name, remoteProxyConnectionString }]));
  return {
    ...(r.ai ? { ai: { binding: "EMBER_AI", remoteProxyConnectionString } } : {}),
    ...(Object.keys(r.vectorize).length ? { vectorize: map(r.vectorize, "index_name") } : {}),
    ...(Object.keys(r.aiSearch).length ? { aiSearchInstances: map(r.aiSearch, "instance_name") } : {}),
    ...(r.browser ? { browserRendering: { binding: "EMBER_BROWSER", remoteProxyConnectionString } } : {}),
    ...(r.images ? { images: { binding: "EMBER_IMAGES", remoteProxyConnectionString } } : {}),
  };
}

/**
 * `ember dev` at `ember.shards` > 1 (#217 c6d): a place key generated on this machine at the first run and kept in the
 * state directory (`.ember/auth-place-key`, mode 0600), so the local Auth shards keep their boot record across runs.
 * It never leaves the machine and is never printed.
 */
function devPlaceKey(project: Project): string {
  const file = join(project.stateDir, "auth-place-key");
  if (existsSync(file)) return readFileSync(file, "utf8").trim();
  const key = randomBytes(32).toString("hex");
  mkdirSync(project.stateDir, { recursive: true });
  writeFileSync(file, `${key}\n`, { mode: 0o600 });
  return key;
}

export function miniflareOptions(project: Project, build: WorkerBuild, opts: LocalOptions = {}): MiniflareOptions {
  const c = project.config;
  const localAuth = build.auth?.kind === "local";
  const emberVersion = runtimeVersion(project.dir);
  const host = opts.host ?? "127.0.0.1";
  // Local only: a fixed per-project secret (dev sessions survive restarts) and, with a known port, a pinned issuer.
  const authVars: Record<string, string> = localAuth
    ? {
        EMBER_AUTH_SECRET: `ember-dev-only-secret-${c.project}-do-not-use-in-production`,
        ...(opts.port ? { EMBER_AUTH_URL: `http://${host}:${opts.port}` } : {}),
        // `ember.shards` (#217 c6d): the key kept on this machine, and the record `ember deploy` writes (B-1 on #420).
        ...(build.authShards ? { EMBER_AUTH_PLACE_KEY: devPlaceKey(project), EMBER_AUTH_SHARDS: `${build.authShards.n}${build.authShards.locationHint ? `@${build.authShards.locationHint}` : ""}` } : {}),
      }
    : {};
  // Miniflare 5 takes a new config shape; the v4 (flat) options are converted by miniflare itself.
  return convertV4MiniflareOptions({
    workers: [
      {
        name: `ember-${c.project}-local`,
        // The main module and its chunks (code splitting), named relative to it as in the deploy upload.
        modules: [
          { type: "ESModule", path: build.outFile, contents: build.code },
          ...(build.modules ?? []).map((m) => ({ type: "ESModule" as const, path: join(dirname(build.outFile), m.name), contents: m.code })),
        ],
        modulesRoot: dirname(build.outFile),
        compatibilityDate: c.compatibilityDate,
        // The deploy's flags (`workerCompatibilityFlags`): the same module registry runs the same chunks locally.
        compatibilityFlags: workerCompatibilityFlags({ compatibilityDate: c.compatibilityDate, ...(c.compatibilityFlags ? { compatibilityFlags: c.compatibilityFlags } : {}), auth: localAuth, splitModules: !!build.modules?.length }),
        durableObjects: Object.fromEntries(doClasses(localAuth).map((d) => [d.binding, { className: d.className, useSQLite: true }])),
        bindings: { EMBER_ENV: "local", [LOCAL_DEV_VAR]: "1", EMBER_PROJECT: c.project, ...(c.locationHint ? { EMBER_LOCATION_HINT: c.locationHint } : {}),
          ...(emberVersion ? { EMBER_RUNTIME_VERSION: emberVersion } : {}),
          // `ember dev` with EMBER_ADMIN_TOKEN set enables GET /api/_ember/status locally.
          ...(process.env.EMBER_ADMIN_TOKEN ? { EMBER_ADMIN_TOKEN: process.env.EMBER_ADMIN_TOKEN } : {}),
          ...authVars,
          // External indexes (Vectorize / AI Search) have no local emulation: the explicit local fallback stores
          // them in each shard's SQLite (brute-force vectors, BM25 text, hash embeddings without Workers AI).
          EMBER_AI_INDEXES: "local",
          // Files (resources.files): local R2 in proxy mode; download URLs absolute when the port is known.
          ...(c.resources?.files && opts.port ? { EMBER_PUBLIC_URL: `http://${host}:${opts.port}` } : {}),
          ...(opts.replicas ? { EMBER_REPLICAS_LAYOUT: "pull" } : {}),
          ...opts.vars,
          ...(opts.directory ? { EMBER_DIR_LAYOUT: opts.directory } : {}) },
        ...(c.resources?.files || opts.replicas ? { r2Buckets: [...(c.resources?.files ? ["EMBER_FILES"] : []), ...(opts.replicas ? ["EMBER_REPLICAS"] : [])] } : {}),
        ...(opts.registry ? { d1Databases: DEV_REGISTRY_D1 } : {}),
        ...componentLocal(c.project, opts.components),
        ...(opts.remote ? remoteBindingOptions(opts.remote) : {}),
      },
    ],
    ...(opts.persist === false ? {} : { resourcePersistencePath: join(project.stateDir, "state") }),
    host,
    port: opts.port ?? 0,
    // The System DO is driven by the Worker's Cron Trigger in production; locally hit /cdn-cgi/handler/scheduled.
    unsafeTriggerHandlers: true,
    logRequests: false,
  });
}

export async function startLocal(project: Project, build: WorkerBuild, opts: LocalOptions = {}): Promise<{ mf: Miniflare; url: URL }> {
  const mf = new Miniflare(miniflareOptions(project, build, opts));
  const url = await mf.ready;
  return { mf, url };
}
