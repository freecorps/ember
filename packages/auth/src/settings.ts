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
import { disabledPathsOf, workerRefreshOffReason, type DisabledPaths } from "./disabled-paths.ts";
import { DEFAULT_PREWARM, prewarmOf, type PrewarmOption } from "./minted.ts";
import { getSessionStaticOf, type GetSessionStatic } from "./refresh/get-session-static.ts";
import { jwtTtlSeconds, refreshOptionsOf } from "./refresh/options.ts";
import { authBasePath } from "./types.ts";
import { createVerifier, type SessionInfo, type SessionQuery, type Verifier } from "./verify.ts";
import { JwksUnavailable } from "./verify-core.ts";
import { bucketOfTag } from "./routing.ts";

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
  /** `feedRetention`: the `max-age` of closed pages and the spill filter in the colo cache (§3.4, b6). */
  feedRetentionMs: number;
  /** What Better Auth's cookie getter reads (b7): absent when it is not plain data, and then cookie requests are `no-token`. */
  cookie?: AuthRefreshCookieSettings;
  /** The cookie cache (`session.cookieCache`, b7); absent when it is off. `version` null: a function, never re-issued. */
  cookieCache?: { maxAge: number; strategy: "compact" | "jwe"; version: string | null };
  /**
   * Whether the Worker answers `GET /get-session` from the grant (docs/design/get-session-worker.md §1.5, G5, G8), why
   * not, and the app hooks an opt-in skips there. Absent (settings from an older CLI) or `on: false`: every
   * `/get-session` is one plain Auth DO call, as before.
   */
  getSession?: GetSessionStatic;
}

/** Cookie attributes as Better Auth merges them (`createCookieGetter`), plain data only. */
export type RefreshCookieAttributes = { sameSite?: string; path?: string; domain?: string; secure?: boolean; httpOnly?: boolean; partitioned?: boolean; maxAge?: number };

/**
 * `advanced`'s cookie options (b7), so the Worker names and attributes cookies as Better Auth does (`cookie.ts`'s
 * `authCookiesOf`). Better Auth's prefix is the project (Ember sets `cookiePrefix`); `useSecureCookies` absent means the
 * issuer's scheme decides, as Better Auth's string `baseURL` does (the Worker path always has a static issuer, §4.4).
 */
export interface AuthRefreshCookieSettings {
  useSecureCookies?: boolean;
  /** `crossSubDomainCookies` when enabled: its `domain`, else the issuer's hostname. */
  crossSubDomain?: { domain?: string };
  defaultAttributes?: RefreshCookieAttributes;
  cookies?: { [K in "session_token" | "session_data" | "dont_remember"]?: { name?: string; attributes?: RefreshCookieAttributes } };
}

const ATTRIBUTE_TYPES: Record<keyof RefreshCookieAttributes, string> = { sameSite: "string", path: "string", domain: "string", secure: "boolean", httpOnly: "boolean", partitioned: "boolean", maxAge: "number" };

/** `v` as plain cookie attributes, or null when any attribute is something the Worker cannot carry (an `expires` Date). */
function attributesOf(v: unknown): RefreshCookieAttributes | null | undefined {
  if (v === undefined) return undefined;
  if (typeof v !== "object" || v === null) return null;
  const out: Record<string, unknown> = {};
  for (const [k, x] of Object.entries(v)) {
    if (x === undefined) continue;
    if (typeof x !== ATTRIBUTE_TYPES[k as keyof RefreshCookieAttributes]) return null;
    out[k] = x;
  }
  return out as RefreshCookieAttributes;
}

/** The cookie part of the static settings (b7), or undefined when an option is not plain data. */
function refreshCookieOf(advanced: unknown): AuthRefreshCookieSettings | undefined {
  const a = (advanced ?? {}) as { useSecureCookies?: unknown; crossSubDomainCookies?: { enabled?: unknown; domain?: unknown }; defaultCookieAttributes?: unknown; cookies?: Record<string, { name?: unknown; attributes?: unknown } | undefined> };
  const out: AuthRefreshCookieSettings = {};
  if (typeof a.useSecureCookies === "boolean") out.useSecureCookies = a.useSecureCookies;
  if (a.crossSubDomainCookies?.enabled) out.crossSubDomain = typeof a.crossSubDomainCookies.domain === "string" && a.crossSubDomainCookies.domain ? { domain: a.crossSubDomainCookies.domain } : {};
  const dflt = attributesOf(a.defaultCookieAttributes);
  if (dflt === null) return undefined;
  if (dflt) out.defaultAttributes = dflt;
  for (const k of ["session_token", "session_data", "dont_remember"] as const) {
    const c = a.cookies?.[k];
    if (!c) continue;
    const attributes = attributesOf(c.attributes);
    if (attributes === null || (c.name !== undefined && typeof c.name !== "string")) return undefined;
    (out.cookies ??= {})[k] = { ...(typeof c.name === "string" && c.name ? { name: c.name } : {}), ...(attributes ? { attributes } : {}) };
  }
  return out;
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

/**
 * `AuthStaticSettings.refresh` of a resolved config: absent unless `ember.refresh.mode` is `"worker"`, and absent when
 * Better Auth's `disabledPaths` disables `/token` (#358, `workerRefreshOffReason`).
 */
export function refreshStaticOf(config: {
  disabledPaths?: unknown;
  plugins?: readonly unknown[] | undefined;
  ember?: { refresh?: unknown; jwtTtl?: unknown; cookieCacheMaxAge?: unknown } | undefined;
  advanced?: unknown;
  session?: { cookieCache?: { enabled?: unknown; maxAge?: unknown; strategy?: unknown; version?: unknown } | undefined } | undefined;
  hooks?: unknown;
  account?: unknown;
  rateLimit?: unknown;
}): AuthRefreshStaticSettings | undefined {
  const r = refreshOptionsOf(config.ember, "auth");
  if (r?.mode !== "worker" || workerRefreshOffReason(config.disabledPaths, "/token") !== null) return undefined;
  const plugins = (config.plugins ?? []) as Array<{ id?: unknown; options?: { requireSignature?: unknown } }>;
  const keys = plugins.filter((p) => p?.id === "api-key").map(apiKeyHeadersOf);
  const cookie = refreshCookieOf(config.advanced);
  // As `resolveAuthOptions` sets it: on unless disabled, `maxAge` from the config, else `ember.cookieCacheMaxAge`, else 300.
  const cc = config.session?.cookieCache;
  const maxAge = typeof cc?.maxAge === "number" ? cc.maxAge : typeof config.ember?.cookieCacheMaxAge === "number" ? config.ember.cookieCacheMaxAge : 300;
  const version = cc?.version === undefined ? "1" : typeof cc.version === "string" ? cc.version : null;
  const cookieCache = cc?.enabled === false ? undefined : { maxAge, strategy: cc?.strategy === "jwe" ? ("jwe" as const) : ("compact" as const), version };
  return {
    mode: "worker",
    feedMaxAgeMs: r.feedMaxAgeMs,
    reconfirmAfterMs: r.reconfirmAfterMs,
    jwtTtlS: jwtTtlSeconds(config.ember?.jwtTtl)!,
    requireSignature: plugins.some((p) => p?.id === "bearer" && p.options?.requireSignature === true),
    apiKeyHeaders: [...new Set(keys.flatMap((k) => k.headers))].sort(),
    apiKeyCustomGetter: keys.some((k) => k.custom),
    feedRetentionMs: r.feedRetentionMs,
    ...(cookie ? { cookie } : {}),
    ...(cookieCache ? { cookieCache } : {}),
    getSession: getSessionStaticOf(config),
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
   * How long, in seconds, the claims of `ember.claims` may be used (`ember.jwtTtl`, or its default where that is an
   * absolute time); false in a config without them. With them the Worker takes no identity from a cookie cache, which
   * lacks them (#651). Absent from a build by an older CLI, where nobody knows: it acts as with them.
   */
  appClaims?: number | false;
  /**
   * How long a JWT lives, in seconds (`ember.jwtTtl`); null where that is no duration (a number is an absolute time). A
   * shard remembers a revocation for as long (`EmberAuthHook.tokenTtl`). Absent from a build by an older CLI: not known.
   */
  tokenTtl?: number | null;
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
  /**
   * Better Auth's `disabledPaths` (#358, `disabled-paths.ts`), when it disables any: the array (sorted, its string
   * entries) or a string (Better Auth's substring test). A request to one of them goes to the Auth DO as is, where
   * Better Auth answers its 404 first, so the Worker serves none of them itself (`/jwks` from its cache, the captcha,
   * the password work). Null: a value Better Auth cannot read (a truthy non-array, non-string: it fails every
   * request), so every auth request goes to the Auth DO. Absent: none (also in settings from an older CLI, which
   * `sameStaticSettings` tells apart).
   */
  disabledPaths?: DisabledPaths | null;
  /**
   * `ember.shards` (#217 c6d, §2.1), only when above 1, with `ember.locationHint` when set: the Worker routes with them
   * before Better Auth loads, and the full path refuses to construct when the config resolves to other values.
   */
  shards?: number;
  locationHint?: string;
  /** `ember.prewarm` (#243, `minted.ts`), its default included. Absent only from an older CLI's build: not known, and nothing is woken. */
  prewarm?: PrewarmOption;
}

export interface AuthWorkerSettings {
  hasher: "default" | "config";
  ipAddress?: TurnstileIpAddressOptions;
  /** `ember.passwordRules` of the config (merged over `PASSWORD_RULES`). */
  passwordRules?: Record<string, PasswordRule>;
  /**
   * `rateLimit.enabled` as the config has it, null where it says nothing: whether the Worker asks the limiter before it hashes
   * a password (`checksRateLimitEarly`). Absent from a build by an older CLI: not known, and it asks (the Auth DO decides).
   */
  rateLimit?: boolean | null;
}

/**
 * The var only `ember dev` sets (`startLocal`, `packages/cli/src/local.ts`) on its local Worker: Better Auth's rate
 * limiter defaults to off there. `ember deploy` never uploads it (it refuses it in `ember.json` `vars`, and `ember env`
 * refuses every `EMBER_*` name); a Worker that embeds the runtime must never set it in production.
 */
export const LOCAL_DEV_VAR = "EMBER_LOCAL_DEV";

/** Whether Better Auth's limiter is asked before a password is hashed (#288): not where it is off, a call that would say nothing (#454). */
export const checksRateLimitEarly = (enabled: boolean | null | undefined, env: AuthEnv): boolean => enabled ?? env[LOCAL_DEV_VAR] !== "1";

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

/** `AuthStaticSettings.appClaims`: `ember.jwtTtl` in seconds; a time that is no lifetime (a number, one in the past) counts as the default. */
const claimsTtl = (jwtTtl: unknown): number => {
  const s = jwtTtlSeconds(jwtTtl);
  return s !== null && s > 0 ? s : jwtTtlSeconds(undefined)!;
};

/** From a resolved Better Auth config (`EmberAuthConfig`, the value form). */
export function staticSettingsOfResolved(config: {
  basePath?: string | undefined;
  disabledPaths?: unknown;
  baseURL?: unknown;
  session?: { cookieCache?: { strategy?: unknown } | undefined } | undefined;
  plugins?: readonly { id?: unknown }[] | undefined;
  emailAndPassword?: { password?: { hash?: unknown; verify?: unknown } | undefined } | undefined;
  advanced?: { ipAddress?: unknown } | undefined;
  rateLimit?: { enabled?: unknown } | undefined;
  ember?: { claims?: unknown; passwordRules?: Record<string, PasswordRule> | undefined; refresh?: unknown; jwtTtl?: unknown; shards?: number | undefined; locationHint?: string | undefined; prewarm?: unknown } | undefined;
}): AuthStaticSettings {
  const pw = config.emailAndPassword?.password;
  const ipAddress = ipAddressOf(config.advanced?.ipAddress);
  const rules = config.ember?.passwordRules;
  const refresh = refreshStaticOf(config as Parameters<typeof refreshStaticOf>[0]);
  // Sorted: a reordered list is the same set (`sameStaticSettings` compares the arrays). A string stays as is (Better
  // Auth's substring test); a value Better Auth cannot read (null here) turns the refresh off (`refreshStaticOf`).
  const d = disabledPathsOf(config.disabledPaths);
  const disabledPaths = d === null || typeof d === "string" ? d : [...new Set(d)].sort();
  const shards = config.ember?.shards ?? 1;
  const hint = config.ember?.locationHint;
  return {
    basePath: authBasePath(config.basePath),
    ...(typeof config.baseURL === "string" ? { baseURL: config.baseURL } : {}),
    cookieStrategy: config.session?.cookieCache?.strategy === "jwe" ? "jwe" : "compact",
    appClaims: config.ember?.claims ? claimsTtl(config.ember.jwtTtl) : false,
    tokenTtl: jwtTtlSeconds(config.ember?.jwtTtl),
    ...(config.plugins?.some((p) => p?.id === "oauth-provider") ? { issuerMetadata: true as const } : {}),
    // `userPasswordHooks`: the config's hooks are used only when it gives both.
    worker: {
      hasher: pw?.hash && pw.verify ? "config" : "default",
      ...(ipAddress ? { ipAddress } : {}),
      ...(rules && Object.keys(rules).length ? { passwordRules: rules } : {}),
      rateLimit: typeof config.rateLimit?.enabled === "boolean" ? config.rateLimit.enabled : null,
    },
    ...(refresh ? { refresh } : {}),
    ...(disabledPaths === null || disabledPaths.length ? { disabledPaths } : {}),
    ...(shards > 1 ? { shards, ...(hint ? { locationHint: hint } : {}) } : {}),
    prewarm: prewarmOf(config.ember?.prewarm, "auth") ?? DEFAULT_PREWARM,
  };
}

/** An older CLI's settings do not say `rateLimit` (the Worker then asks, which is right for both). */
function sameWorkerSettings({ rateLimit: a, ...rest }: AuthWorkerSettings, { rateLimit: b, ...others }: AuthWorkerSettings): boolean {
  return (a === undefined || b === undefined || a === b) && JSON.stringify(rest) === JSON.stringify(others);
}

/** Whether two static settings agree (`lazy.ts` checks the build's against the runtime's). */
export function sameStaticSettings(a: AuthStaticSettings, b: AuthStaticSettings): boolean {
  return (
    a.basePath === b.basePath &&
    a.baseURL === b.baseURL &&
    a.cookieStrategy === b.cookieStrategy &&
    // An older CLI's settings do not say (the Worker then acts as with them, which is right for both).
    (a.appClaims === undefined || b.appClaims === undefined || a.appClaims === b.appClaims) &&
    (a.tokenTtl === undefined || b.tokenTtl === undefined || a.tokenTtl === b.tokenTtl) &&
    a.issuerMetadata === b.issuerMetadata &&
    // An older CLI's settings have no `worker` (that isolate then loads the config for the Worker's own work).
    (a.worker === undefined || b.worker === undefined || sameWorkerSettings(a.worker, b.worker)) &&
    // An older CLI embeds no `refresh` (the Auth DO decides the mode, §6.1): absent on either side is no difference.
    (a.refresh === undefined || b.refresh === undefined || JSON.stringify(a.refresh) === JSON.stringify(b.refresh)) &&
    // #358: compared as they are (an older CLI's settings carry none): a config that disables a path the build did not
    // know about loads the full path, which reads them from the config.
    JSON.stringify(a.disabledPaths === undefined ? [] : a.disabledPaths) === JSON.stringify(b.disabledPaths === undefined ? [] : b.disabledPaths) &&
    // An older CLI's settings do not say (nothing is woken until the config is loaded).
    (a.prewarm === undefined || b.prewarm === undefined || JSON.stringify(a.prewarm) === JSON.stringify(b.prewarm))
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
  /** The Auth DO stub; for a session lookup, the one for that query (its Auth shard at N > 1, #217 c1). */
  stub: (q?: SessionQuery) => VerifierStub;
  /** Auth shards (#217 c4a): one key cache per shard, the one a token's `kid` tag names (`verify-core.ts`). */
  shards?: { n: number; stub: (shard: number) => VerifierStub };
}): Verifier {
  const shards = o.shards;
  const issuer = staticIssuer({ baseURL: o.settings.baseURL, env: o.env, config: o.config });
  return createVerifier({
    issuer,
    audience: issuer,
    jwks: {
      static: o.settings.jwks ?? parseJwksEnv(o.env.EMBER_AUTH_JWKS),
      fetch: () => o.stub().getJwks(),
      ...(shards ? { shards: { n: shards.n, fetch: (k: number) => shards.stub(k).getJwks(), shardOfKid: (kid: string | undefined) => (bucketOfTag(kid) ?? 0) % shards.n } } : {}),
    },
    cookie: { secret: secretOf(o.settings, o.env), prefix: o.project, strategy: o.config.cookieStrategy },
    lookup: (q) => o.stub(q).lookupSession(q),
    ...(o.config.appClaims === false ? {} : { appClaims: typeof o.config.appClaims === "number" ? o.config.appClaims : jwtTtlSeconds(undefined)! }),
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
  let jwks: JSONWebKeySet | null;
  try {
    jwks = await (await verifier()).publicJwks();
  } catch (e) {
    // Auth shards (#217 c4a): a shard's keys could not be fetched; the union is never answered without them.
    if (!(e instanceof JwksUnavailable)) throw e;
    return Response.json({ code: "AuthRemoteUnavailable", message: `AuthRemoteUnavailable: ${e.message}` }, { status: 503, headers: { "retry-after": "1", "cache-control": "no-store" } });
  }
  if (!jwks) return null;
  return new Response(JSON.stringify(jwks), { headers: { "content-type": "application/json", "cache-control": JWKS_CACHE_CONTROL } });
}
