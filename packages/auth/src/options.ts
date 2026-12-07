/**
 * Turn a user `defineAuth(...)` config into the final Better Auth options Ember runs.
 *
 * Pure (no Cloudflare APIs): the CLI calls it at codegen time with no database so
 * `getAuthTables(options)` sees exactly the tables the `Auth` DO will create (the injected jwt
 * plugin adds `jwks`, `rateLimit.storage: "database"` adds `rateLimit`).
 */
import type { BetterAuthOptions, BetterAuthPlugin } from "better-auth";
import { createAuthEndpoint, createAuthMiddleware, getSessionFromCtx } from "better-auth/api";
import { bearer, jwt } from "better-auth/plugins";
import type { AuthSession, EmberAuthConfig, EmberAuthExtras } from "./define.ts";
import { deferGenericOAuthDiscovery } from "./generic-oauth.ts";

import { DEFAULT_BASE_PATH, jwtIssuer } from "./settings.ts";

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
  /**
   * Rotated secrets, newest first (`EMBER_AUTH_SECRET_R<n>`): Better Auth's versioned `secrets` (the first signs and
   * encrypts, the others decrypt); `secret` stays as the legacy key for payloads encrypted before any rotation.
   */
  secrets?: Array<{ version: number; value: string }>;
  baseURL?: string;
  database?: BetterAuthOptions["database"];
  /** Replaces `emailAndPassword.password` (the Auth DO passes its pre-hashed lookup here). */
  password?: PasswordHooks;
  onUserChange?: UserChangeHook;
  /**
   * The Auth DO runs under `ember dev` (`EMBER_ENV=local`): Better Auth's rate limiter defaults to off. Absent or
   * false is a deployed app (`ember deploy`, or a Worker that embeds the runtime), where it defaults to on. An explicit
   * `rateLimit.enabled` in the config wins either way.
   */
  local?: boolean;
}

/**
 * The header the rate limiter keys on, unless the config names its own (`advanced.ipAddress.ipAddressHeaders`):
 * Cloudflare sets `cf-connecting-ip` on every request from the internet and a client cannot forge it. Better Auth's own
 * default, `x-forwarded-for`, is whatever the client sends.
 */
export const RATE_LIMIT_IP_HEADERS: readonly string[] = ["cf-connecting-ip"];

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
  // Trailing slashes off: with `advanced.skipTrailingSlashes` the router sends `/token/` to `/token`.
  const route = url.pathname.startsWith(basePath) ? url.pathname.slice(basePath.length).replace(/\/+$/, "") : null;
  if (route === null || !MINTS_JWT.has(route) || url.searchParams.get("disableCookieCache") === "true") return request;
  url.searchParams.set("disableCookieCache", "true");
  return new Request(url, request);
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
 */
function emberSessionPlugin(): BetterAuthPlugin {
  return {
    id: "ember-session",
    hooks: {
      before: [
        {
          matcher: (ctx: { path?: string }) => MINTS_JWT.has(ctx.path ?? ""),
          handler: createAuthMiddleware(async (ctx) => ({ context: { query: { ...ctx.query, disableCookieCache: true } } })),
        },
      ],
    },
    endpoints: {
      [EMBER_SESSION_ENDPOINT]: createAuthEndpoint.serverOnly({ method: "GET", requireHeaders: true }, async (ctx) =>
        ctx.json(await getSessionFromCtx(ctx, { disableCookieCache: true })),
      ),
    },
  } as BetterAuthPlugin;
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
  const claims = extras.claims;
  plugins.push(
    jwt({
      jwt: {
        expirationTime: extras.jwtTtl ?? DEFAULT_JWT_TTL,
        ...(issuer ? { issuer, audience: issuer } : {}),
        definePayload: async (s) => {
          const session = s as unknown as AuthSession;
          const org = session.session.activeOrganizationId;
          return {
            sid: session.session.id,
            email: session.user.email,
            name: session.user.name,
            emailVerified: session.user.emailVerified,
            ...(typeof org === "string" ? { org } : {}),
            ...(claims ? await claims(session) : {}),
          };
        },
      },
    }) as unknown as BetterAuthPlugin,
  );
  if (!plugins.some((p) => p.id === "bearer")) plugins.push(bearer() as unknown as BetterAuthPlugin);
  plugins.push(emberSessionPlugin());

  const cookieCache = options.session?.cookieCache;
  const strategy = cookieCache?.strategy ?? "compact";
  if (strategy === "jwt") throw new Error('auth: session.cookieCache.strategy "jwt" is not supported; use "compact" (default) or "jwe"');

  // Profile sync runs as the *first* plugin's hooks: Better Auth runs plugin `databaseHooks` in plugin order and the
  // config's own last, and a plugin's `user.create.after` may write the user (stripe's `createCustomerOnSignUp`), whose
  // `update` would otherwise reach the outbox before the `create` (an upserting `users.sync` would end on the stale row).
  const onUserChange = r.onUserChange;
  if (onUserChange) plugins.unshift(profileSyncPlugin(onUserChange));

  const out: BetterAuthOptions = {
    ...options,
    basePath: options.basePath ?? DEFAULT_BASE_PATH,
    plugins,
    advanced: {
      ...options.advanced,
      cookiePrefix: r.project,
      ipAddress: {
        ...options.advanced?.ipAddress,
        // Better Auth treats an empty list as unset (`x-forwarded-for`), so it gets the Cloudflare header too.
        ipAddressHeaders: options.advanced?.ipAddress?.ipAddressHeaders?.length ? options.advanced.ipAddress.ipAddressHeaders : [...RATE_LIMIT_IP_HEADERS],
      },
    },
    session: {
      ...options.session,
      cookieCache: {
        maxAge: extras.cookieCacheMaxAge ?? DEFAULT_COOKIE_CACHE_MAX_AGE,
        ...cookieCache,
        enabled: cookieCache?.enabled ?? true,
        strategy,
      },
    },
    // No secondaryStorage (PLAN §9): rate limits live in the Auth DO's SQLite. On by default in a deployed app (#285):
    // Better Auth's own default is `NODE_ENV === "production"`, which no Ember Worker sets. Off under `ember dev`.
    rateLimit: { ...options.rateLimit, enabled: options.rateLimit?.enabled ?? !r.local, storage: options.rateLimit?.storage ?? "database" },
  };
  if (baseURL) out.baseURL = baseURL;
  if (r.secret) out.secret = r.secret;
  if (r.secrets?.length) out.secrets = r.secrets;
  if (r.database) out.database = r.database;
  // Also without `emailAndPassword` (only a plugin's password endpoints, e.g. phoneNumber() over imported credentials):
  // Better Auth reads the hasher from here for every endpoint, and without the plan's hooks the DO would hash again.
  // `enabled: false` is what an absent section means (email sign-in/sign-up stay off).
  if (r.password) {
    out.emailAndPassword = { ...options.emailAndPassword, enabled: options.emailAndPassword?.enabled ?? false, password: r.password };
  }
  return out;
}
