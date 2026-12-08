/**
 * The light part of the Worker side: what `verify(token)` needs (secrets, issuer, cookie strategy, JWKS from the env,
 * the Auth DO stub), without Better Auth. `worker.ts` (the whole of it) and `lazy.ts` (Better Auth loaded on first
 * use) both build their verifier here, so the two paths verify exactly the same way.
 *
 * Imports nothing heavy: `jose` through `verify.ts` (Better Auth's cookie-cache decoder is imported there on first use),
 * types otherwise.
 */
import type { JSONWebKeySet } from "jose";
import type { AuthEnv, EmberAuthConfig, EmberAuthFactory } from "./define.ts";
import type { PasswordRule } from "./password-rules.ts";
import type { TurnstileIpAddressOptions } from "./turnstile.ts";
import { jwtTtlSeconds, refreshOptionsOf } from "./refresh/options.ts";
import { DEFAULT_BASE_PATH } from "./types.ts";
import { createVerifier, type SessionInfo, type SessionQuery, type Verifier } from "./verify.ts";

export { DEFAULT_BASE_PATH } from "./types.ts";
export { authDurationMs, jwtTtlSeconds } from "./refresh/options.ts";

/** The JWT issuer Ember pins when `baseURL` is static; null means "resolved per request". */
export function jwtIssuer(baseURL: string | undefined): string | null {
  if (!baseURL) return null;
  return new URL(baseURL).origin;
}

/**
 * The issuer (and audience) of Ember's JWTs when it is known without a request: `settings.baseURL`, else env
 * `EMBER_AUTH_URL` (which `ember deploy` always sets), else the config's string `baseURL`. Null: resolved per request,
 * so the Worker cannot mint (docs/design/auth-refresh.md §4.4).
 */
export function staticIssuer(o: { baseURL?: string | undefined; env: AuthEnv; config: { baseURL?: string | undefined } }): string | null {
  return jwtIssuer(o.baseURL ?? stringEnv(o.env, "EMBER_AUTH_URL") ?? o.config.baseURL);
}

/**
 * What the Worker needs for its refresh path (§11 row 2), known without Better Auth. Absent: the Worker path is off.
 * The rollout window comes from the DO's pages (`cvW`), never from here; `cookie`/`cookieCache` arrive with b7.
 */
export interface AuthRefreshStaticSettings {
  mode: "worker";
  /** A. */
  feedMaxAgeMs: number;
  reconfirmAfterMs: number;
  /** `ember.jwtTtl` in seconds (`jwtTtlSeconds`). */
  jwtTtlS: number;
  /** The bearer plugin's `requireSignature`. */
  requireSignature: boolean;
  /** The headers the api-key plugin reads a key from (its configurations that create sessions), lower case. */
  apiKeyHeaders: string[];
  /** The api-key plugin has a `customAPIKeyGetter` (or its headers could not be read): the Worker path is off. */
  apiKeyCustomGetter: boolean;
}

/**
 * The headers the api-key plugin reads a key from, read off its own session hook (`hooks.before`' matcher, which looks
 * for a key in every configuration with `enableSessionForAPIKeys`): Better Auth exposes no options on the plugin
 * object. The matcher is asked with a request that holds no header, recording the names it reads; anything else it
 * touches (a `customAPIKeyGetter` reads what it likes), or a throw, says `custom`.
 */
function apiKeyHeadersOf(plugin: unknown): { headers: string[]; custom: boolean } {
  const hooks = (plugin as { hooks?: { before?: Array<{ matcher?: unknown }> } }).hooks?.before ?? [];
  const names = new Set<string>();
  let custom = false;
  const headers = { get: (name: unknown) => (typeof name === "string" ? names.add(name.toLowerCase()) : (custom = true), null) };
  const ctx = new Proxy({}, { get: (_t, k) => (k === "headers" ? headers : ((custom = true), undefined)) });
  for (const h of hooks) {
    if (typeof h.matcher !== "function") continue;
    try {
      (h.matcher as (c: unknown) => unknown)(ctx);
    } catch {
      custom = true;
    }
  }
  return { headers: [...names].sort(), custom };
}

/** `AuthStaticSettings.refresh` of a resolved config: absent unless `ember.refresh.mode` is `"worker"`. */
export function refreshStaticOf(config: { plugins?: readonly unknown[] | undefined; ember?: { refresh?: unknown; jwtTtl?: unknown } | undefined }): AuthRefreshStaticSettings | undefined {
  const r = refreshOptionsOf(config.ember, "auth");
  if (r?.mode !== "worker") return undefined;
  const plugins = (config.plugins ?? []) as Array<{ id?: unknown; options?: { requireSignature?: unknown } }>;
  const keys = plugins.filter((p) => p?.id === "api-key").map(apiKeyHeadersOf);
  return {
    mode: "worker",
    feedMaxAgeMs: r.feedMaxAgeMs,
    reconfirmAfterMs: r.reconfirmAfterMs,
    jwtTtlS: jwtTtlSeconds(config.ember?.jwtTtl)!,
    requireSignature: plugins.some((p) => p?.id === "bearer" && p.options?.requireSignature === true),
    apiKeyHeaders: [...new Set(keys.flatMap((k) => k.headers))].sort(),
    apiKeyCustomGetter: keys.some((k) => k.custom),
  };
}

export const stringEnv = (env: AuthEnv, k: string) => (typeof env[k] === "string" && env[k] ? (env[k] as string) : undefined);

export function parseJwksEnv(v: unknown): JSONWebKeySet | null {
  if (!v) return null;
  try {
    const j = (typeof v === "string" ? JSON.parse(v) : v) as JSONWebKeySet;
    return Array.isArray(j?.keys) ? j : null;
  } catch {
    return null;
  }
}

/** Generation 0: the deploy-time secret (also Better Auth's legacy key for payloads from before any rotation). */
export function baseSecretOf(settings: { secret?: string }, env: AuthEnv): string {
  const s = settings.secret ?? stringEnv(env, "EMBER_AUTH_SECRET") ?? stringEnv(env, "BETTER_AUTH_SECRET");
  if (!s) throw new Error("auth: missing secret (set EMBER_AUTH_SECRET)");
  return s;
}

/** `ember keys rotate --auth-secret` adds EMBER_AUTH_SECRET_R<n>; newest first. */
export function rotatedSecretsOf(settings: { secret?: string }, env: AuthEnv): Array<{ version: number; value: string }> {
  if (settings.secret) return [];
  return Object.entries(env)
    .map(([k, v]) => [/^EMBER_AUTH_SECRET_R(\d+)$/.exec(k)?.[1], v] as const)
    .filter((e): e is readonly [string, string] => e[0] !== undefined && typeof e[1] === "string" && e[1] !== "")
    .map(([n, value]) => ({ version: Number(n), value }))
    .sort((a, b) => b.version - a.version);
}

/** The secret that signs now (cookie cache, sessions): the newest generation. */
export const secretOf = (settings: { secret?: string }, env: AuthEnv) => rotatedSecretsOf(settings, env)[0]?.value ?? baseSecretOf(settings, env);

/**
 * What the Worker needs from `auth.config.ts` to verify tokens and route `/api/auth/*`, known without loading Better
 * Auth. The CLI computes it at build time (`authStaticSettings`) and embeds it in the Worker entry; the full
 * `emberAuth` computes the same from the resolved config (and the lazy path checks they agree).
 */
export interface AuthStaticSettings {
  basePath: string;
  /** `baseURL` of the config when it is a string (the issuer falls back to it after `EMBER_AUTH_URL`). */
  baseURL?: string;
  cookieStrategy: "jwe" | "compact";
  /**
   * The oauth-provider plugin is on: it answers the issuer metadata (`/.well-known/openid-configuration`,
   * `/.well-known/oauth-authorization-server`) at the origin's root, outside `basePath`, where OAuth clients look for it.
   */
  issuerMetadata?: true;
  /**
   * What the Worker's own `/api/auth/*` work (Turnstile, password hashing) needs, so it runs without Better Auth or
   * the config: whether the config brings its own password `hash`/`verify` (then the Worker loads it to hash),
   * `advanced.ipAddress` (the `remoteip` sent to Turnstile) and the config's own password-bearing endpoints
   * (`ember.passwordRules`). Absent in settings from an older CLI: the Worker loads the config for that work, as before.
   */
  worker?: AuthWorkerSettings;
  /**
   * Worker-side refresh (`ember.refresh.mode: "worker"`, docs/design/auth-refresh.md §11 row 2). Absent: the Worker
   * path is off (also in settings from an older CLI, which `sameStaticSettings` treats as equal: the Auth DO decides).
   */
  refresh?: AuthRefreshStaticSettings;
}

export interface AuthWorkerSettings {
  hasher: "default" | "config";
  ipAddress?: TurnstileIpAddressOptions;
  /** `ember.passwordRules` of the config (merged over `PASSWORD_RULES`). */
  passwordRules?: Record<string, PasswordRule>;
}

/** `advanced.ipAddress`, the fields the Turnstile gate reads (plain data, embedded in the Worker entry). */
function ipAddressOf(v: unknown): TurnstileIpAddressOptions | undefined {
  if (typeof v !== "object" || v === null) return undefined;
  const o = v as Record<string, unknown>;
  const strings = (x: unknown) => (Array.isArray(x) && x.every((e) => typeof e === "string") ? (x as string[]) : undefined);
  const out: TurnstileIpAddressOptions = {};
  const headers = strings(o.ipAddressHeaders);
  if (headers) out.ipAddressHeaders = headers;
  if (typeof o.disableIpTracking === "boolean") out.disableIpTracking = o.disableIpTracking;
  if (typeof o.ipv6Subnet === "number") out.ipv6Subnet = o.ipv6Subnet;
  const proxies = strings(o.trustedProxies);
  if (proxies) out.trustedProxies = proxies;
  return Object.keys(out).length ? out : undefined;
}

/** Issuer metadata paths of the oauth-provider plugin (the JWT issuer is the origin, so they sit at the root). */
const ISSUER_METADATA_PATHS = new Set(["/.well-known/openid-configuration", "/.well-known/oauth-authorization-server"]);

/** Whether the Auth DO answers `path`: `<basePath>/*`, plus the issuer metadata when the oauth-provider plugin is on. */
export function isAuthPath(path: string, s: AuthStaticSettings): boolean {
  if (path === s.basePath || path.startsWith(s.basePath + "/")) return true;
  return s.issuerMetadata === true && ISSUER_METADATA_PATHS.has(path);
}

/** From a resolved Better Auth config (`EmberAuthConfig`, the value form). */
export function staticSettingsOfResolved(config: {
  basePath?: string | undefined;
  baseURL?: unknown;
  session?: { cookieCache?: { strategy?: unknown } | undefined } | undefined;
  plugins?: readonly { id?: unknown }[] | undefined;
  emailAndPassword?: { password?: { hash?: unknown; verify?: unknown } | undefined } | undefined;
  advanced?: { ipAddress?: unknown } | undefined;
  ember?: { passwordRules?: Record<string, PasswordRule> | undefined; refresh?: unknown; jwtTtl?: unknown } | undefined;
}): AuthStaticSettings {
  const pw = config.emailAndPassword?.password;
  const ipAddress = ipAddressOf(config.advanced?.ipAddress);
  const rules = config.ember?.passwordRules;
  const refresh = refreshStaticOf(config as Parameters<typeof refreshStaticOf>[0]);
  return {
    basePath: config.basePath ?? DEFAULT_BASE_PATH,
    ...(typeof config.baseURL === "string" ? { baseURL: config.baseURL } : {}),
    cookieStrategy: config.session?.cookieCache?.strategy === "jwe" ? "jwe" : "compact",
    ...(config.plugins?.some((p) => p?.id === "oauth-provider") ? { issuerMetadata: true as const } : {}),
    // `userPasswordHooks`: the config's hooks are used only when it gives both.
    worker: {
      hasher: pw?.hash && pw.verify ? "config" : "default",
      ...(ipAddress ? { ipAddress } : {}),
      ...(rules && Object.keys(rules).length ? { passwordRules: rules } : {}),
    },
    ...(refresh ? { refresh } : {}),
  };
}

/** Whether two static settings agree (`lazy.ts` checks the build's against the runtime's). */
export function sameStaticSettings(a: AuthStaticSettings, b: AuthStaticSettings): boolean {
  return (
    a.basePath === b.basePath &&
    a.baseURL === b.baseURL &&
    a.cookieStrategy === b.cookieStrategy &&
    a.issuerMetadata === b.issuerMetadata &&
    // An older CLI's settings have no `worker` (that isolate then loads the config for the Worker's own work).
    (a.worker === undefined || b.worker === undefined || JSON.stringify(a.worker) === JSON.stringify(b.worker)) &&
    // An older CLI embeds no `refresh` (the Auth DO decides the mode, §6.1): absent on either side is no difference.
    (a.refresh === undefined || b.refresh === undefined || JSON.stringify(a.refresh) === JSON.stringify(b.refresh))
  );
}

/**
 * For the CLI (Node, at build): the static settings of the default export of `ember/auth.config.ts`, or null when
 * the config is the function form (`defineAuth((env) => ...)`: the values may depend on the env, so the Worker loads
 * the config to verify, as before).
 */
export function authStaticSettings(input: EmberAuthConfig | EmberAuthFactory | Record<string, unknown>): AuthStaticSettings | null {
  if (typeof input !== "object" || input === null || "factory" in input) return null;
  return staticSettingsOfResolved(input as Parameters<typeof staticSettingsOfResolved>[0]);
}

/** Narrow RPC surface of the Auth DO the verifier needs. */
export interface VerifierStub {
  getJwks(): Promise<JSONWebKeySet>;
  lookupSession(q: SessionQuery): Promise<SessionInfo | null>;
}

/** The Worker's verifier: JWT against the JWKS (embedded, else the Auth DO), cookie cache, session lookup. */
export function makeVerifier(o: {
  project: string;
  settings: { baseURL?: string; secret?: string; sensitive?: boolean; jwks?: JSONWebKeySet };
  config: AuthStaticSettings;
  env: AuthEnv;
  stub: () => VerifierStub;
}): Verifier {
  const issuer = staticIssuer({ baseURL: o.settings.baseURL, env: o.env, config: o.config });
  return createVerifier({
    issuer,
    audience: issuer,
    jwks: {
      static: o.settings.jwks ?? parseJwksEnv(o.env.EMBER_AUTH_JWKS),
      fetch: () => o.stub().getJwks(),
    },
    cookie: { secret: secretOf(o.settings, o.env), prefix: o.project, strategy: o.config.cookieStrategy },
    lookup: (q) => o.stub().lookupSession(q),
    ...(o.settings.sensitive !== undefined ? { sensitive: o.settings.sensitive } : {}),
  });
}

/** `Cache-Control` of `<basePath>/jwks` answered by the Worker (keys rotate with a grace period of days). */
export const JWKS_CACHE_CONTROL = "public, max-age=300";

/** `GET <basePath>/jwks`: public keys, never behind the captcha gate. */
export const isJwksRequest = (request: Request, route: string) => route === "/jwks" && request.method === "GET";

/**
 * `GET <basePath>/jwks` from the Worker's verifier (its cached copy of the Auth DO's JWKS, served as the DO answered it:
 * newest first and marked `order: "newest-first"` by a DO with #298), or null to let the Auth DO answer (another path or
 * method, or the JWKS could not be read).
 */
export async function jwksFromVerifier(request: Request, route: string, verifier: () => Promise<Verifier> | Verifier): Promise<Response | null> {
  if (!isJwksRequest(request, route)) return null;
  const jwks = await (await verifier()).publicJwks();
  if (!jwks) return null;
  return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json", "cache-control": JWKS_CACHE_CONTROL } });
}
