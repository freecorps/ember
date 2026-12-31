/**
 * Turn a user `defineAuth(...)` config into the final Better Auth options Ember runs.
 *
 * Pure (no Cloudflare APIs): the CLI calls it at codegen time with no database so
 * `getAuthTables(options)` sees exactly the tables the `Auth` DO will create (the injected jwt
 * plugin adds `jwks`, `rateLimit.storage: "database"` adds `rateLimit`).
 */
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { bearer, jwt, magicLink, organization } from "better-auth/plugins";
import { acceptOnce, cleanRefusal, refuseMember } from "./accept-invitation.ts";
import { appClaimsOf, type AppClaims } from "./app-claims.ts";
import type { AuthSession, EmberAuthConfig, EmberAuthExtras } from "./define.ts";
import { clientIpHeaders, RATE_LIMIT_IP_HEADERS } from "./client-ip.ts";
import { usesNumericIds } from "./ddl.ts";
import { deferGenericOAuthDiscovery } from "./generic-oauth.ts";
import { overlay, sectionOf, viewOf, wrapped } from "./overlay.ts";
import { patternKey } from "./rate-limit-check.ts";
import { withoutReservedClaims } from "./refresh/claims.ts";
import { rebuildApiKey } from "./shards/api-key.ts";
import type { ShardHooks } from "./shards/placement.ts";
import { deferSend } from "./shards/sends.ts";

import { DEFAULT_BASE_PATH, jwtIssuer } from "./settings.ts";
import { authBasePath } from "./types.ts";

export { DEFAULT_BASE_PATH, jwtIssuer };
export const DEFAULT_JWT_TTL = "5m";
export const DEFAULT_COOKIE_CACHE_MAX_AGE = 5 * 60;

export type UserChangeEvent = "create" | "update" | "delete";
/**
 * Profile sync hook (PLAN §9): called in the `Auth` DO after a user row is created, updated or
 * deleted (Better Auth runs `databaseHooks.*.after` once the write has committed). The runtime
 * wires this to an outbox that delivers `internal.users.sync` to the target shard.
 */
export type UserChangeHook = (event: UserChangeEvent, user: Record<string, unknown>) => void | Promise<void>;

export type PasswordHooks = {
  hash: (password: string) => Promise<string>;
  verify: (data: { hash: string; password: string }) => Promise<boolean>;
};

export interface ResolveOptions {
  /** Project name: becomes `advanced.cookiePrefix` (PLAN §21). */
  project: string;
  secret?: string;
  /** `ember.claims` as this Auth object runs it (`appClaimsOf`): the mint and the lookups count its runs together. */
  appClaims?: AppClaims;
  /**
   * Rotated secrets, newest first (`EMBER_AUTH_SECRET_R<n>`): Better Auth's versioned `secrets` (the first signs and
   * encrypts, the others decrypt); `secret` stays as the legacy key for payloads encrypted before any rotation.
   */
  secrets?: Array<{ version: number; value: string }>;
  baseURL?: string;
  /** `defineApp({ origins })` in this env (exact origins): added to the config's `trustedOrigins`. */
  origins?: Iterable<string>;
  database?: BetterAuthOptions["database"];
  /** Replaces `emailAndPassword.password` (the Auth DO passes its pre-hashed lookup here). */
  password?: PasswordHooks;
  onUserChange?: UserChangeHook;
  /**
   * The Auth DO runs under `ember dev` (`EMBER_LOCAL_DEV=1`, `LOCAL_DEV_VAR`): Better Auth's rate limiter defaults to
   * off. Absent or false is a deployed app (`ember deploy`, or a Worker that embeds the runtime), where it defaults to
   * on. An explicit `rateLimit.enabled` in the config wins either way.
   */
  local?: boolean;
  /**
   * Whether Better Auth's router has an endpoint for this request (method and path; the Auth DO answers it from the
   * router's own table, `routes.ts`). Better Auth runs its rate limiter before routing, so without it a request to a
   * path no endpoint serves (or a CORS preflight) would write a limiter row before its 404: with it, every
   * `customRules` entry and a catch-all `/**` skip such requests (the router still answers them, 404).
   */
  routable?: (request: Request) => boolean | Promise<boolean>;
  /**
   * Called by an after-hook of `/token` and `/get-session` with the session Better Auth answered with (the Auth DO's
   * grant issuance, docs/design/auth-refresh.md §2.2 step 2): the slid one after a slide. The Auth DO scopes it to the
   * request it handles: `wanted()` is false outside it, and the hook then does nothing.
   */
  captureSession?: SessionCapture;
  /**
   * N > 1 Auth shards (#217 c1, docs/design/auth-sharding.md §2.2; at `ember.shards` > 1 since c6d):
   * tagged ids from Ember's generator, session ids and tokens in their user's bucket, tagged magic-link tokens. Absent
   * (N = 1): none of it, and the options are exactly today's.
   */
  shards?: ShardHooks;
  /**
   * The limiter's storage when it is Better Auth's database one (no `customStorage` of the app's): the Auth DO's own
   * rows, on Auth shards each key counted on its own shard (#217 c4a, D-c9; `shards/rate-limit.ts`).
   */
  rateLimitStorage?: RateLimitStorage;
  /**
   * The pattern of the route with path parameters that serves a path below `basePath` (`authRoutePatterns`): the limiter
   * counts the requests of some such routes in one bucket (#291, `patternKey`). Undefined: the path's own bucket.
   */
  routePattern?: (path: string) => Promise<string | undefined>;
  /**
   * Internal (Auth DO only, #288): first plugin's `onRequest` hook. Used only when `rateLimit.storage === "memory"`
   * without `customStorage` (where Better Auth's in-memory `Map` is module-private) so an early rate-limit check can
   * run Better Auth's `onRequestRateLimit` and stop before any other plugin's `onRequest`, routing, or endpoint.
   */
  rateLimitProbe?: () => Response | undefined;
}

interface RateLimitStorage {
  consume(key: string, rule: { window: number; max: number }): Promise<{ allowed: boolean; retryAfter: number | null }>;
}

export interface SessionCapture {
  wanted(): boolean;
  /** `request`: the hook context's (`ctx.request`), which a nested `auth.api` call made inside the request lacks. */
  capture(c: CapturedSession, request: Request | undefined): void;
}

/** What the session plugin's after-hook captures for a grant (§2.2): the row Better Auth used, and how it slides. */
export interface CapturedSession {
  path: string;
  session: { id: string; token: string; userId: string; expiresAt: number };
  /** `dontRememberMe`, `disableSessionRefresh` or `deferSessionRefresh`: Better Auth never slides it on a GET. */
  neverSlides: boolean;
  /** Seconds (`session.expiresIn`, `session.updateAge`). */
  expiresIn: number;
  updateAge: number;
  /** The cookie-cache cookie's name (`session_data`, with its secure prefix), and its strategy. */
  sessionDataCookie: string;
  cookieStrategy: "compact" | "jwe";
  /**
   * The session and user Better Auth answered with, as `/get-session` outputs them (`returned: false` fields dropped),
   * JSON round-tripped: the grant's `"out"` body, and what any body must reproduce (get-session-worker.md §1.2).
   */
  out: { session: unknown; user: unknown };
}

export { RATE_LIMIT_IP_HEADERS };

/**
 * The var only `ember dev` sets (`startLocal`, `packages/cli/src/local.ts`) on its local Worker: Better Auth's rate
 * limiter defaults to off there. `ember deploy` never uploads it (it refuses it in `ember.json` `vars`, and `ember env`
 * refuses every `EMBER_*` name); a Worker that embeds the runtime must never set it in production.
 */
export const LOCAL_DEV_VAR = "EMBER_LOCAL_DEV";

/**
 * Paths Ember exempts from Better Auth's rate limiter by default (`customRules: { <path>: false }`), relative to
 * `basePath`. `/get-session` and `/token` need a valid session token already (high entropy, nothing to guess) and are
 * what every client, SSR proxy and `remoteAuth` satellite calls to refresh its JWT, often many users behind one address;
 * `/ok` is the health check. A `customRules` key of the app's that matches the path wins (Better Auth uses the first
 * key that matches, and Ember's come after the app's).
 */
export const RATE_LIMIT_EXEMPT_PATHS: readonly string[] = ["/get-session", "/token", "/ok"];

type RateLimitRules = NonNullable<NonNullable<BetterAuthOptions["rateLimit"]>["customRules"]>;
type RateLimitRule = RateLimitRules[string];

/**
 * The app's `customRules`, then Ember's exemptions for the paths the app did not name. With `routable` (the Auth DO),
 * every rule also skips requests no endpoint serves, and a catch-all `/**` (unless the app has one) does the same for
 * paths no rule names: Better Auth then neither counts nor writes them, and its router answers 404.
 */
function rateLimitRules(app: RateLimitRules | undefined, routable: ResolveOptions["routable"]): RateLimitRules {
  const rules: RateLimitRules = { ...app };
  for (const path of RATE_LIMIT_EXEMPT_PATHS) if (!Object.hasOwn(rules, path)) rules[path] = false;
  if (!routable) return rules;
  if (!Object.hasOwn(rules, "/**")) rules["/**"] = (_request, current) => current;
  const onlyRoutable = (rule: RateLimitRule): RateLimitRule =>
    rule === false ? false : async (request, current) => ((await routable(request)) ? (typeof rule === "function" ? rule(request, current) : rule) : false);
  return Object.fromEntries(Object.entries(rules).map(([path, rule]) => [path, onlyRoutable(rule)]));
}

/**
 * The limiter's `customStorage`: Ember's (`rateLimitStorage`) or the app's own, with the bucket of a route that has
 * one for all values (`patternKey`). Undefined where Better Auth's own storage stays (`"memory"`, or no Auth DO): it gives no way to its keys.
 */
function rateLimitStorageOf(app: BetterAuthOptions["rateLimit"], r: ResolveOptions): RateLimitStorage | undefined {
  const own = app?.customStorage as RateLimitStorage | undefined;
  const storage = own ?? ((app?.storage ?? "database") === "database" ? r.rateLimitStorage : undefined);
  const { routePattern } = r;
  if (!storage || !routePattern) return storage;
  return { consume: async (key, rule) => storage.consume(await patternKey(key, rule, routePattern, app?.customRules), rule) };
}

/** The id of the plugin that keeps the app's rule windows visible to Better Auth's prune (`rateLimitWindowsPlugin`). */
const RATE_LIMIT_WINDOWS_PLUGIN = "ember-rate-limit-windows";

/**
 * Better Auth deletes `rateLimit` rows older than the longest window it can see (`getConfiguredRateLimitWindows`): the
 * global window, its special rules, every plugin's `rateLimit` and the `customRules` that are objects, never the ones
 * that are functions. `rateLimitRules` turns the app's object rules into functions, so without this a rule
 * `{ window: 3600, max: 1 }` would see its row pruned after about 60 s and allow a request per minute. This plugin
 * carries the longest of those windows under a rule that matches no path, so the prune keeps their rows. `undefined`
 * when there is nothing to carry (no `routable`, or no app object rule). The limiter reads a rule at each request, so
 * the window is read at each prune too: a rule object the app changes later is not pruned by its old window (#497).
 */
function rateLimitWindowsPlugin(app: RateLimitRules | undefined, routable: ResolveOptions["routable"]): BetterAuthPlugin | undefined {
  if (!routable || !app) return undefined;
  const rules = Object.values(app).filter((rule) => rule && typeof rule === "object");
  if (rules.length === 0) return undefined;
  const longest = () => Math.max(0, ...rules.map((rule) => rule.window).filter((w) => Number.isFinite(w)));
  return { id: RATE_LIMIT_WINDOWS_PLUGIN, rateLimit: [{ pathMatcher: () => false, get window() { return longest(); }, max: 1 }] };
}

const PROJECT_RE = /^[a-z0-9][a-z0-9_-]{0,62}$/;

/** The server-only endpoint the Auth DO reads sessions with (`auth.api[EMBER_SESSION_ENDPOINT]`). */
export const EMBER_SESSION_ENDPOINT = "emberSession";

/**
 * `onUserChange` as the `databaseHooks` of a plugin (`init` → `options.databaseHooks`), so they run before every other
 * plugin's and the config's: the outbox gets a user's events in the order the writes happened.
 */
function profileSyncPlugin(onUserChange: UserChangeHook): BetterAuthPlugin {
  const hook = (event: UserChangeEvent) => ({ after: async (user: Record<string, unknown>) => void (await onUserChange(event, user)) });
  return {
    id: "ember-profile-sync",
    init: () => ({ options: { databaseHooks: { user: { create: hook("create"), update: hook("update"), delete: hook("delete") } } } }),
  } as BetterAuthPlugin;
}

/** The id of the plugin `rateLimitProbe` installs (#288). */
export const RATE_LIMIT_PROBE_PLUGIN = "ember-rate-limit-probe";

/** First plugin when `rateLimitProbe` is given (#288): stops `auth.handler` right after `onRequestRateLimit`. */
function rateLimitProbePlugin(probe: () => Response | undefined): BetterAuthPlugin {
  return {
    id: RATE_LIMIT_PROBE_PLUGIN,
    onRequest: async () => {
      const response = probe();
      return response ? { response } : undefined;
    },
  } as BetterAuthPlugin;
}

/** The endpoints that mint an Ember JWT from the caller's session: `/token`, and `/get-session` (`set-auth-jwt`). */
const MINTS_JWT = new Set(["/token", "/get-session"]);

/**
 * The Auth DO's request to Better Auth: a JWT-minting endpoint gets `disableCookieCache=true` in its URL, so every
 * request hook sees it too. The app's `hooks.before` runs before any plugin's (and plugins' before Ember's): one that
 * calls `getSessionFromCtx(ctx)` would otherwise resolve the session from the cookie cache and leave it in
 * `ctx.context.session`, which the endpoint then returns without reading the row (`emberSessionPlugin`'s hook only
 * changes what the endpoint gets).
 */
export function strictSessionRequest(request: Request, basePath: string): Request {
  const url = new URL(request.url);
  if (!mintsRoute(url, basePath) || url.searchParams.get("disableCookieCache") === "true") return request;
  url.searchParams.set("disableCookieCache", "true");
  return new Request(url, request);
}

/** Whether `url` is one of `MINTS_JWT`. Trailing slashes off: with `advanced.skipTrailingSlashes` the router sends `/token/` to `/token`. */
export function mintsRoute(url: URL, basePath: string): boolean {
  return url.pathname.startsWith(basePath) && MINTS_JWT.has(url.pathname.slice(basePath.length).replace(/\/+$/, ""));
}

/**
 * `headers` with the cookie cache (`name`, the `session_data` cookie, and its chunks) emptied; the same object when they
 * carry none, or none any more. No endpoint in the Auth DO takes a session from the cache: the row is what says that it has
 * not ended, and the Auth DO has it. Better Auth's flag (`disableCookieCache`) is not enough: it is read from the endpoint's
 * own query, which an endpoint with a query schema of its own drops, and a strict one refuses; and a call that a hook makes
 * with the request's headers has a query of its own.
 *
 * Emptied, not removed: Better Auth reads an empty value as no cache, and still finds the names, so a chunk that a new
 * value does not need, or a sign-out ends, is expired in the browser.
 *
 * `token`: the session cookie's name. The first cookie of that name stays, whatever it looks like: Better Auth takes that one
 * for the token. (`defineAuth` refuses a name that looks like a chunk; options that did not go through it may have one.)
 */
export function withoutCachedSession(headers: Headers, name: string, token: string): Headers {
  const cookie = headers.get("cookie");
  const plain = (n: string) => n.replace(/^__Secure-/, "");
  const [bare, session] = [plain(name), plain(token)];
  if (!cookie?.includes(bare)) return headers;
  const cache = (key: string) => {
    if (key === bare) return true;
    // As the loosest of Better Auth's readers takes a chunk's number (`getCookieCache`): `parseInt` of its last part.
    return key.startsWith(`${bare}.`) && !Number.isNaN(Number.parseInt(key.slice(key.lastIndexOf(".") + 1) || "0", 10));
  };
  const seen = new Set<string>();
  const emptied = cookie.split(";").map((pair) => {
    const eq = pair.indexOf("=");
    const key = pair.slice(0, Math.max(eq, 0)).trim();
    if (!cache(plain(key))) return pair;
    if (plain(key) === session && !seen.has(key)) return seen.add(key), pair;
    return pair.slice(0, eq + 1);
  }).join(";");
  if (emptied === cookie) return headers;
  const out = new Headers(headers);
  out.set("cookie", emptied);
  return out;
}

/** The routes of Better Auth and its plugins that can answer with another session than the request's, by how they begin. */
const SIGNS_IN = /^\/(sign-in|sign-up|callback|oauth2\/callback|oauth-proxy-callback|magic-link\/verify|verify-email|email-otp\/verify-email|multi-session\/set-active|one-tap\/callback|one-time-token\/verify|passkey\/verify-(authentication|registration)|phone-number\/verify|siwe\/verify|two-factor\/verify-|sso\/callback|sso\/saml2\/sp\/acs)/;
export function signsIn(url: URL, basePath: string): boolean {
  return url.pathname.startsWith(`${basePath}/`) && SIGNS_IN.test(url.pathname.slice(basePath.length));
}

/**
 * `headers` without the session they name: its cookie (`token`) emptied, not removed, so that the request still counts as one
 * with cookies (Better Auth checks its origin for that); and with `bearer`, which says that the session came by one, no
 * `authorization`, which would take the cookie's place. Any other `authorization` is the app's, and stays.
 */
export function withoutSession(headers: Headers, token: string, bearer: boolean): Headers {
  const out = new Headers(headers);
  const cookie = headers.get("cookie");
  if (cookie !== null) out.set("cookie", cookie.split(";").map((pair) => (pair.slice(0, Math.max(pair.indexOf("="), 0)).trim() === token ? pair.slice(0, pair.indexOf("=") + 1) : pair)).join(";"));
  if (bearer) out.delete("authorization");
  return out;
}

/**
 * A request to Better Auth as the Auth DO makes every one: its session is the row's, for the endpoint, for every hook and
 * for a call that one makes with this request's headers (`withoutCachedSession`; on the routes that mint, the flag of
 * `strictSessionRequest` too). The same object when nothing is to change: a second time never makes another one.
 */
export function sessionFromRow(request: Request, basePath: string, name: string, token: string): Request {
  const headers = withoutCachedSession(request.headers, name, token);
  return strictSessionRequest(headers === request.headers ? request : new Request(request, { headers }), basePath);
}

/**
 * Injected next to jwt() and bearer().
 *
 * - `auth.api[EMBER_SESSION_ENDPOINT]`: Ember's own session read (bearer and session-token lookups, the session behind
 *   a password check). `auth.api.getSession` is the public `/get-session`, which a plugin may replace: `customSession`
 *   answers whatever the app's function returns (extra fields, or a session without its id), and Ember needs the
 *   session row as Better Auth has it. This runs the same resolution `/token` uses (`getSessionFromCtx`: the request
 *   hooks first, so bearer tokens and API-key headers work), with no path, so no HTTP client reaches it.
 * - A JWT is minted from the session row, never from the cookie cache: the cache (signed session copy, valid up to
 *   `cookieCacheMaxAge`) would keep minting fresh 5 min identities for a session already ended (signed out elsewhere,
 *   revoked, the user banned or removed). These endpoints run in the Auth DO next to its SQLite, so the read is local.
 *   Over HTTP the Auth DO also puts the flag in the URL (`strictSessionRequest`), for the hooks that run before this.
 *   The request's cookie cache is empty as well, there and for every other endpoint (`withoutCachedSession`).
 */
function emberSessionPlugin(capture?: SessionCapture): BetterAuthPlugin {
  return {
    id: "ember-session",
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => MINTS_JWT.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => ({ context: { query: { ...ctx.query, disableCookieCache: true } } })),
        },
      ],
      ...(capture ? { after: [{ matcher: (ctx: { path?: string }) => MINTS_JWT.has(ctx.path ?? ""), handler: createAuthMiddleware(async (ctx) => captureHook(ctx, capture)) }] } : {}),
    },
    endpoints: {
      // `disableRefresh`: the read does not extend the session (`getSessionFromCtx` takes it from the query).
      [EMBER_SESSION_ENDPOINT]: createAuthEndpoint.serverOnly({ method: "GET", requireHeaders: true }, async (ctx) =>
        ctx.json(await getSessionFromCtx(ctx, { disableCookieCache: true })),
      ),
    },
  } as BetterAuthPlugin;
}

type HookCtx = Parameters<Parameters<typeof createAuthMiddleware>[0]>[0];

/**
 * `{ session, user }` of a session value, as plain JSON (dates as ISO strings), or null. A value JSON cannot carry (a
 * BigInt, a cycle) cannot be Better Auth's answer either (`ctx.json` serializes it the same way), so null here only
 * means "no body": the grant goes without `b`, and `/get-session` takes the DO path, which answers as Better Auth does.
 */
const outOf = (v: unknown): CapturedSession["out"] | null => {
  const o = v as { session?: unknown; user?: unknown } | null | undefined;
  if (!o || typeof o.session !== "object" || o.session === null || typeof o.user !== "object" || o.user === null) return null;
  try {
    return JSON.parse(JSON.stringify({ session: o.session, user: o.user })) as CapturedSession["out"];
  } catch {
    return null;
  }
};

const sessionRow = (v: unknown): CapturedSession["session"] | null => {
  const s = (v as { session?: Record<string, unknown> } | null | undefined)?.session;
  if (!s || typeof s.id !== "string" || typeof s.token !== "string" || typeof s.userId !== "string") return null;
  const exp = s.expiresAt instanceof Date ? s.expiresAt.getTime() : new Date(String(s.expiresAt)).getTime();
  return Number.isFinite(exp) ? { id: s.id, token: s.token, userId: s.userId, expiresAt: exp } : null;
};

/**
 * The session Better Auth answered with: on `/token`, `ctx.context.session` (`getSessionFromCtx` stores the slid one
 * there); on `/get-session`, the answer itself, which holds the slid session where `ctx.context.session` keeps the row
 * it read (`session.mjs`).
 */
async function captureHook(ctx: HookCtx, capture: SessionCapture): Promise<void> {
  if (!capture.wanted()) return;
  const c = ctx.context as unknown as {
    session?: unknown;
    returned?: unknown;
    sessionConfig: { expiresIn: number; updateAge: number };
    options: BetterAuthOptions;
    authCookies: { sessionData: { name: string }; dontRememberToken: { name: string } };
    secret: string;
  };
  const fromAnswer = ctx.path === "/get-session" && sessionRow(c.returned) !== null;
  const session = fromAnswer ? sessionRow(c.returned) : sessionRow(c.session);
  if (!session) return;
  const out = outOf(fromAnswer ? c.returned : c.session) ?? { session: null, user: null };
  const dontRememberMe = await ctx.getSignedCookie(c.authCookies.dontRememberToken.name, c.secret).catch(() => null);
  const o = c.options.session as { disableSessionRefresh?: boolean; deferSessionRefresh?: boolean; cookieCache?: { strategy?: string } } | undefined;
  capture.capture(
    {
    path: ctx.path ?? "",
    session,
    neverSlides: !!dontRememberMe || !!o?.disableSessionRefresh || !!o?.deferSessionRefresh,
    expiresIn: c.sessionConfig.expiresIn,
    updateAge: c.sessionConfig.updateAge,
    sessionDataCookie: c.authCookies.sessionData.name,
    cookieStrategy: o?.cookieCache?.strategy === "jwe" ? "jwe" : "compact",
    out,
    },
    ctx.request,
  );
}

export function assertProjectName(project: string) {
  if (!PROJECT_RE.test(project)) {
    throw new Error(`auth: project name "${project}" must match ${PROJECT_RE} (it is used as the cookie prefix)`);
  }
}


function stripEmber(config: EmberAuthConfig | BetterAuthOptions): { options: BetterAuthOptions; extras: EmberAuthExtras } {
  const { ember, __emberAuth: _brand, ...options } = config as EmberAuthConfig;
  return { options: options as BetterAuthOptions, extras: ember ?? {} };
}

export function userPasswordHooks(config: EmberAuthConfig | BetterAuthOptions): PasswordHooks | undefined {
  const p = (config as BetterAuthOptions).emailAndPassword?.password;
  return p?.hash && p.verify ? { hash: p.hash, verify: p.verify } : undefined;
}

/**
 * The claims of a session, registered names aside: what `definePayload` puts in its JWT. The Auth DO answers the same for
 * a session token, a cookie or a `sensitive` check (#651), so what a function sees of a caller does not depend on the
 * credential that came. `ember.claims` is spread last: it may replace a name of Ember's, or take it out (`undefined`).
 * With one, all of it goes through what a JWT's payload does (`jose`: a structured clone, then JSON), so a value that no
 * JWT can carry throws for every credential, and one that JSON changes is changed for every one.
 */
export function sessionClaims(config: EmberAuthConfig | BetterAuthOptions, local?: boolean, claims: AppClaims | undefined = appClaimsOf(config)): (session: AuthSession) => Promise<Record<string, unknown>> {
  // Registered names (`iss`, `exp`, ...) from `ember.claims` are dropped in every mode (#217): they used to override
  // Better Auth's own (a `claims` returning `exp` could outlive the 5 min TTL), and the Worker minter could not agree.
  // So is `sid` (#217 b4): revocation and the final check of a request nothing was captured for key on it.
  let warnedRegistered = false;
  const appClaims = async (session: AuthSession): Promise<Record<string, unknown>> => {
    if (!claims) return {};
    const { claims: kept, dropped } = withoutReservedClaims(await claims(session));
    if (dropped.length && local && !warnedRegistered) {
      warnedRegistered = true;
      console.warn(`ember: auth ember.claims returned claim names Ember sets itself (${dropped.join(", ")}); it drops these`);
    }
    return kept;
  };
  return async (session) => {
    const org = session.session.activeOrganizationId;
    const all = {
      sid: session.session.id,
      email: session.user.email,
      name: session.user.name,
      emailVerified: session.user.emailVerified,
      ...(typeof org === "string" ? { org } : {}),
      ...(await appClaims(session)),
    };
    return claims ? (JSON.parse(JSON.stringify(structuredClone(all))) as Record<string, unknown>) : all;
  };
}

export function resolveAuthOptions(config: EmberAuthConfig | BetterAuthOptions, r: ResolveOptions): BetterAuthOptions {
  assertProjectName(r.project);
  const { options, extras } = stripEmber(config);
  // genericOAuth's OIDC discovery leaves Better Auth's init (which every request awaits): `generic-oauth.ts`.
  const plugins: BetterAuthPlugin[] = ((options.plugins ?? []) as BetterAuthPlugin[]).map(deferGenericOAuthDiscovery);
  if (plugins.some((p) => p.id === "jwt")) {
    throw new Error("auth: Ember adds the jwt() plugin itself (5 min tokens verified in the Worker); remove it from auth.config.ts");
  }
  const baseURL = r.baseURL ?? (typeof options.baseURL === "string" ? options.baseURL : undefined);
  const issuer = jwtIssuer(baseURL);
  const payload = sessionClaims(config, r.local, r.appClaims);
  plugins.push(
    jwt({
      jwt: {
        expirationTime: extras.jwtTtl ?? DEFAULT_JWT_TTL,
        ...(issuer ? { issuer, audience: issuer } : {}),
        definePayload: (s) => payload(s as unknown as AuthSession),
      },
    }) as unknown as BetterAuthPlugin,
  );
  if (!plugins.some((p) => p.id === "bearer")) plugins.push(bearer() as unknown as BetterAuthPlugin);
  plugins.push(emberSessionPlugin(r.captureSession));

  const cookieCache = options.session?.cookieCache;
  const strategy = cookieCache?.strategy ?? "compact";
  if (strategy === "jwt") throw new Error('auth: session.cookieCache.strategy "jwt" is not supported; use "compact" (default) or "jwe"');

  // Profile sync runs as the *first* plugin's hooks: Better Auth runs plugin `databaseHooks` in plugin order and the
  // config's own last, and a plugin's `user.create.after` may write the user (stripe's `createCustomerOnSignUp`), whose
  // `update` would otherwise reach the outbox before the `create` (an upserting `users.sync` would end on the stale row).
  const onUserChange = r.onUserChange;
  if (onUserChange) plugins.unshift(profileSyncPlugin(onUserChange));
  if (r.rateLimitProbe) plugins.unshift(rateLimitProbePlugin(r.rateLimitProbe));
  const windows = rateLimitWindowsPlugin(options.rateLimit?.customRules, r.routable);
  if (windows) plugins.push(windows);
  const rateLimitStorage = rateLimitStorageOf(options.rateLimit, r);

  const out: BetterAuthOptions = {
    ...options,
    basePath: authBasePath(options.basePath),
    plugins,
    advanced: sectionOf(options.advanced, {
      cookiePrefix: r.project,
      // Ember reads an empty list as unset (`cf-connecting-ip`), where Better Auth would read it as "no header" and fall
      // back to the client-chosen `x-forwarded-for` (`client-ip.ts`).
      ipAddress: sectionOf(options.advanced?.ipAddress, { ipAddressHeaders: clientIpHeaders(options.advanced?.ipAddress?.ipAddressHeaders) }),
    }),
    session: sectionOf(options.session, {
      cookieCache: sectionOf(cookieCache, {
        ...(cookieCache && "maxAge" in cookieCache ? {} : { maxAge: extras.cookieCacheMaxAge ?? DEFAULT_COOKIE_CACHE_MAX_AGE }),
        enabled: cookieCache?.enabled ?? true,
        strategy,
      }),
    }),
    // No secondaryStorage (PLAN §9): rate limits live in the Auth DO's SQLite. On by default in a deployed app (#285):
    // Better Auth's own default is `NODE_ENV === "production"`, which no Ember Worker sets. Off under `ember dev`.
    rateLimit: sectionOf(options.rateLimit, {
      enabled: options.rateLimit?.enabled ?? !r.local,
      storage: options.rateLimit?.storage ?? "database",
      customRules: rateLimitRules(options.rateLimit?.customRules, r.routable),
      ...(rateLimitStorage ? { customStorage: rateLimitStorage } : {}),
    }),
  };
  if (baseURL) out.baseURL = baseURL;
  const origins = [...(r.origins ?? [])];
  if (origins.length) out.trustedOrigins = trusting(options.trustedOrigins, origins);
  if (r.secret) out.secret = r.secret;
  if (r.secrets?.length) out.secrets = r.secrets;
  if (r.database) out.database = r.database;
  // Also without `emailAndPassword` (only a plugin's password endpoints, e.g. phoneNumber() over imported credentials):
  // Better Auth reads the hasher from here for every endpoint, and without the plan's hooks the DO would hash again.
  // `enabled: false` is what an absent section means (email sign-in/sign-up stay off).
  if (r.password) {
    const enabled = options.emailAndPassword?.enabled ?? false;
    out.emailAndPassword = sectionOf(options.emailAndPassword, { enabled, password: r.password });
  }
  if (r.shards) return withShardHooks(out, r.shards);
  out.plugins = plugins.map((p) => (p.id === "organization" ? acceptOnce(p) : p));
  return out;
}

/** The app's `trustedOrigins`, in the form it has, and `origins` after them. */
function trusting(app: BetterAuthOptions["trustedOrigins"], origins: string[]): NonNullable<BetterAuthOptions["trustedOrigins"]> {
  return typeof app === "function" ? async (request) => [...((await app(request)) ?? []), ...origins] : [...(app ?? []), ...origins];
}

type OrganizationOptions = NonNullable<Parameters<typeof organization>[0]>;
type OrgHooks = NonNullable<OrganizationOptions["organizationHooks"]>;
type HookData<K extends keyof OrgHooks> = Parameters<NonNullable<OrgHooks[K]>>[0];

/**
 * §6.2 (#217 c5a1, D-85): the organization plugin rebuilt so that the organization's shard registers with a user's home
 * (`refAdd`) before the endpoint's first write of a row naming that user: Better Auth 1.7.28 runs
 * `beforeCreateOrganization`, `beforeCreateInvitation`, `beforeAcceptInvitation`, `beforeAddMember` and
 * `beforeAddTeamMember` after its checks, outside any transaction, with the ids it read and verified (the session's
 * user, the user row), on every path (HTTP and `api()`). accept-invitation's hook runs before it marks the invitation
 * accepted, so a registration that fails answers with the invitation still pending. After it, in `beforeAcceptInvitation`
 * and `beforeAddMember`, somebody who is a member already is refused (#596, #604, `accept-invitation.ts`): several calls
 * at once may all have waited for the registration. The app's own hooks run after both;
 * a row an app hook or another path writes for another user is registered by the router's check before each create.
 * Only the organization's shard registers: its id's tag (a new organization is placed on the shard creating it).
 * Its invitation email waits for the run that commits (RC17, `shards/sends.ts`).
 */
function rebuildOrganization(p: BetterAuthPlugin, refAdd: ShardHooks["refAdd"]): BetterAuthPlugin {
  const o: OrganizationOptions = (p as unknown as { options?: OrganizationOptions }).options ?? {};
  const register = async (userId: unknown, organizationId: unknown) => {
    if (refAdd && typeof userId === "string" && userId) await refAdd(userId, organizationId);
  };
  /** `app`'s hooks, the five below run after the registration of the user each names. */
  const registering = (app: OrgHooks): OrgHooks => {
    const over: OrgHooks = {};
    const first = <K extends keyof OrgHooks>(name: K, users: (d: HookData<K>) => [user: unknown, org: unknown], check?: (d: HookData<K>) => Promise<void>) =>
      wrapped(over, name, () => app[name], (hook) => (async (d: HookData<K>) => {
        // First: it may wait for another shard, and what `check` reads must still hold when Better Auth writes.
        await register(...users(d));
        await check?.(d);
        return (hook as ((d: HookData<K>) => unknown) | undefined)?.call(app, d);
      }) as OrgHooks[K]);
    first("beforeCreateOrganization", (d) => [d.user.id, null]);
    first("beforeCreateInvitation", (d) => [d.invitation.inviterId ?? d.inviter.id, d.organization.id]);
    first("beforeAcceptInvitation", (d) => [d.user.id, d.organization.id], refuseMember);
    first("beforeAddMember", (d) => [d.member.userId, d.organization.id], refuseMember);
    first("beforeAddTeamMember", (d) => [d.teamMember.userId, d.organization.id]);
    return overlay(app, over);
  };
  // Better Auth reads both per request, through the closure of its endpoints over these options: read from the app's at
  // each read. A plugin's `init` may write them: in place (one view per app object), or whole, as the Stripe plugin does
  // (organization mode, #488: `organizationHooks`, each of its hooks run after the one it finds here). Either stays on
  // this Auth DO's view, so the app's plugin never gets it.
  const hooks = viewOf(() => o.organizationHooks, registering);
  const over: OrganizationOptions = { get organizationHooks() { return hooks(); } };
  if ("sendInvitationEmail" in o) wrapped(over, "sendInvitationEmail", () => o.sendInvitationEmail, (send) => deferSend(send, o));
  const rebuilt = organization(overlay(o, over));
  return rebuiltPlugin(p, { ...rebuilt, endpoints: { ...rebuilt.endpoints, acceptInvitation: cleanRefusal(rebuilt.endpoints.acceptInvitation) } });
}

/**
 * `p` with the endpoints and options of `rebuilt`, the same plugin built over other options: only the endpoints read
 * what Ember changes (a closure over the options), so the rest of the app's plugin object is kept (`overlay.ts`).
 */
const rebuiltPlugin = (p: BetterAuthPlugin, rebuilt: { endpoints: unknown; options: unknown }): BetterAuthPlugin =>
  overlay(p, { endpoints: rebuilt.endpoints, options: rebuilt.options } as Partial<BetterAuthPlugin>);

type DatabaseHooks = NonNullable<BetterAuthOptions["databaseHooks"]>;
type SessionHooks = NonNullable<DatabaseHooks["session"]>;
type SessionCreateHooks = NonNullable<SessionHooks["create"]>;
type SessionCreateBefore = NonNullable<SessionCreateHooks["before"]>;

/**
 * The options at N > 1 (§2.2). The adapter draws tagged ids (`doSqliteAdapter`'s `placement`, the factory's
 * `customIdGenerator`), so these options set no `advanced.database.generateId`: Better Auth's paths gated on it
 * (one verification row per identifier, invitations by id without a verified email) behave as at N = 1. An app's own
 * generator, or the deprecated `advanced.generateId`, is refused (D-c10). Also: the context's `generateId`, for the
 * ids Better Auth draws outside the adapter (§2.2's table), tagged by the `ember-shards` plugin; the session create
 * hook run after the app's own, so a session's id and token are always in its user's bucket; the magic-link plugin's
 * endpoints rebuilt with a tagged `generateToken`.
 */
const unwrapped = new WeakMap<object, (id: string) => Promise<unknown>>();
/** #412: Better Auth's own `deleteUser` of an adapter the shard hooks wrapped: what a served `deleteUser` runs, never routed. */
export const ownDeleteUser = (adapter: object): ((id: string) => Promise<unknown>) | undefined => unwrapped.get(adapter);

function withShardHooks(out: BetterAuthOptions, shards: ShardHooks): BetterAuthOptions {
  const advanced = out.advanced as (BetterAuthOptions["advanced"] & { generateId?: unknown }) | undefined;
  if (advanced?.generateId !== undefined || advanced?.database?.generateId !== undefined || usesNumericIds(out)) {
    throw new Error("auth: Auth shards draw tagged ids (docs/design/auth-sharding.md D-c10): remove advanced.database.generateId, advanced.database.useNumberId and advanced.generateId from auth.config.ts");
  }
  const appHooks = out.databaseHooks;
  const tagging = (app: SessionCreateBefore | undefined): SessionCreateBefore => async (session, ctx) => {
    let data: Record<string, unknown> = session;
    if (app) {
      const r: unknown = await app(session, ctx);
      if (r === false) return false;
      if (typeof r === "object" && r !== null && "data" in r) data = { ...data, ...(r as { data: Record<string, unknown> }).data };
    }
    return { data: { ...data, ...shards.sessionIds(data.userId) } as typeof session };
  };
  // One view per app object (`viewOf`): what a plugin's `init` writes to one of them stays. A `before` it writes runs
  // where the app's did, so the session's ids are still tagged.
  const create = viewOf<SessionCreateHooks>(() => appHooks?.session?.create, (h) => overlay(h, wrapped<SessionCreateHooks, "before">({}, "before", () => h.before, tagging)));
  const session = viewOf<SessionHooks>(() => appHooks?.session, (h) => overlay<SessionHooks>(h, { get create() { return create(); } }));
  const plugins = (out.plugins ?? []).map((p) => {
    // API keys carry their owner's shard suffix (D-71); a plugin not built by Ember's `apiKey` is refused there.
    if (p.id === "api-key") return rebuildApiKey(p, (owner) => shards.apiKeySuffix(owner));
    if (p.id === "organization") return rebuildOrganization(p, shards.refAdd);
    if (p.id !== "magic-link") return p;
    const o = (p as unknown as { options?: Parameters<typeof magicLink>[0] }).options;
    if (!o) throw new Error("auth: the magic-link plugin's options could not be read: Auth shards cannot tag its tokens");
    // An app's own token generator: open point of #217 c1 (docs/design/auth-sharding.md, "c1 as built").
    if (o.generateToken) throw new Error("auth: Auth shards tag magic-link tokens; a custom magicLink({ generateToken }) is not supported yet");
    return rebuiltPlugin(p, magicLink(overlay(o, { generateToken: () => shards.magicLinkToken() })));
  });
  // Better Auth's own draws outside the adapter go through the context's generator (`ctx.context.generateId`).
  const tagged: BetterAuthPlugin = {
    id: "ember-shards",
    init: (ctx) => {
      // #412: `deleteUser` routed by the user's home. Better Auth builds `internalAdapter` again after the plugins' `init`
      // (`runPluginInit`): each adapter set is wrapped, once (departure #412-1), its own delete kept for `ownDeleteUser`.
      if (shards.deleteUser) {
        type Adapter = { deleteUser(id: string): Promise<unknown> };
        const wrap = (a: Adapter): Adapter => {
          if (unwrapped.has(a)) return a;
          unwrapped.set(a, a.deleteUser.bind(a));
          a.deleteUser = (id) => shards.deleteUser!(id, unwrapped.get(a)!);
          return a;
        };
        let current = wrap((ctx as unknown as { internalAdapter: Adapter }).internalAdapter);
        Object.defineProperty(ctx, "internalAdapter", { configurable: true, enumerable: true, get: () => current, set: (a: Adapter) => void (current = wrap(a)) });
      }
      return { context: { generateId: ({ model }: { model: string }) => shards.generateId({ model }) } };
    },
  };
  return {
    ...out,
    plugins: [...plugins, tagged],
    databaseHooks: overlay<DatabaseHooks>(appHooks ?? {}, { get session() { return session(); } }),
  };
}
