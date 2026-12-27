/**
 * `defineAuth` for `ember/auth.config.ts`.
 *
 * The config is plain Better Auth options plus an optional `ember` block. It must be a pure value
 * (no database, no secret): the CLI evaluates it in Node at codegen time (`authTablesManifest`,
 * migrations) and the Worker / `Auth` DO evaluate the same module at runtime. Ember injects
 * `database`, `secret`, the `jwt()` and `bearer()` plugins, `advanced.cookiePrefix`, the cookie
 * cache and the password hooks (see `resolveAuthOptions`).
 *
 * Better Auth is pinned to a minor version (`~1.7.28`): the DDL path uses
 * `@better-auth/core/db/internal`, which is not a public API.
 */
import type { BetterAuthOptions } from "better-auth";
import { commandClassesOf, type EmberAuthCommands } from "./command-classes.ts";
import { usesNumericIds } from "./ddl.ts";
import { installFetchTimeout } from "./fetch-timeout.ts";
import { prewarmOf } from "./minted.ts";
import { assertPasswordRules, type PasswordRule } from "./password-rules.ts";
import type { ReservedClaim } from "./refresh/claims.ts";
import { claimsVersionOf, refreshOptionsOf, type RefreshSettings } from "./refresh/options.ts";
import { isAuthShardCount } from "./routing.ts";
import { sessionSubscriptionOf, type SessionEventsOptions } from "./session-events.ts";
import { isMissingPlugin } from "./todo.ts";

// Before auth.config.ts builds its clients (it imports defineAuth first): one that captures `globalThis.fetch` when
// built, like the Stripe SDK's `createFetchHttpClient()`, then gets the bounded fetch (`ember.fetchTimeoutMs`).
installFetchTimeout();

/** Session + user as Better Auth hands them to `jwt.definePayload`. */
export type AuthSession = {
  user: { id: string; email: string; name: string; emailVerified: boolean } & Record<string, unknown>;
  session: { id: string; userId: string; expiresAt: Date } & Record<string, unknown>;
};

/** The app's own indexes of a replica table: index name → fields, in order (`_creationTime` is added last). */
export type ReplicaIndexes = Record<string, readonly string[]>;

/** `ember.replicate` in `auth.config.ts`. */
export interface EmberAuthReplicate {
  organization?: boolean | { shard?: string; indexes?: ReplicaIndexes };
  member?: { indexes?: ReplicaIndexes };
  invitation?: { indexes?: ReplicaIndexes };
  team?: { indexes?: ReplicaIndexes };
  teamMember?: { indexes?: ReplicaIndexes };
  user?: { indexes?: ReplicaIndexes };
  /**
   * The subscriptions of `@better-auth/stripe` whose `referenceId` is an organization, as `auth:subscription` in that
   * organization's shard. Off by default, and needs `organization`. Their Stripe ids (`stripeCustomerId`,
   * `stripeSubscriptionId`, `stripeScheduleId`) are copied too: do not return the whole row to a browser. An app acts on a
   * change with `defineTriggers({ "auth:subscription": … })`.
   */
  subscription?: boolean | { indexes?: ReplicaIndexes };
  /**
   * Events sent to the app's shards, in order per user (contracts.md "Session events"). `session`: each session of a user
   * created or deleted (and updated, with `kinds`), without its token:
   *
   *   replicate: { events: { session: { to: (s) => `user:${s.userId}`, fn: internal.sessions.onEvent } } }
   */
  events?: { session?: SessionEventsOptions };
}

export interface EmberAuthExtras {
  /**
   * Auth shards (docs/design/auth-sharding.md §2.1, §11.1): N, a power of two from 1 to 64; default 1. Sticky: set it
   * before an environment's first deploy, which generates the `EMBER_AUTH_PLACE_KEY` secret; `ember deploy` refuses a
   * change on an existing environment (moving one to N > 1 is #332). At N > 1 some plugins and options are refused
   * (§8), and ids, session tokens and JWT kids are 33 characters.
   */
  shards?: number;
  /** One Cloudflare location hint for every Auth shard (D-c17): only with `shards` > 1, and sticky with it. */
  locationHint?: string;
  /**
   * Extra claims of the identity (keep them small: they ride along with every request / socket). It runs in the Auth DO,
   * for each JWT minted and each check of a session (a session token, a cookie, an API key, `sensitive`): the same user and
   * session give the same claims whichever credential came (#651). They are plain JSON: a value that JSON changes (a
   * `Date`) is changed, one that no JWT can carry (a function, a `bigint`) is a throw. Registered JWT names (`iss`, `sub`,
   * `aud`, `exp`, `nbf`, `iat`, `jti`) and `sid` are dropped: Ember sets them itself. A WebSocket on a session token asks
   * again before `jwtTtl` has passed, so a changed claim counts there within `jwtTtl` too.
   *
   * On a throw nothing is minted, and a check of the session answers 503: the caller tries again, and nobody runs without
   * the claims. An `APIError` of your own is no exception (only `/token` answers with it): to keep a user out, end the
   * session or ban the user, or return a claim that your functions refuse. The function has `fetchTimeoutMs` as a whole,
   * 10 s by default, and then counts as a throw.
   *
   * **Do not call this app with the session it is given** (`session.token`, its cookie): that call needs these very claims,
   * so it waits for the function that waits for it, and nobody can sign in. Use the session's and the user's own fields
   * (`user.additionalFields`, which a function writes through `ctx.authCommands` or `ctx.authAdmin`), or an HTTP route of
   * the app that takes a secret of its own and not the session.
   */
  claims?: (session: AuthSession) => Record<string, unknown> | Promise<Record<string, unknown>>;
  /**
   * JWT lifetime, and how long the claims of `claims` are used for any other credential. Default "5m" (PLAN §9).
   *
   * A JWT says who somebody is until it ends, whatever happens to the session. What ends it earlier is a revocation, on the
   * shards that it reaches (`auth/revoke`, `revokeSockets`), and a shard remembers one for this long and a minute more, 10
   * minutes at least and **24 hours at most**. So with a longer life, or a number (an absolute time to Better Auth), a
   * token may be good again after that: codegen warns. Keep it to minutes, an hour if need be.
   */
  jwtTtl?: string | number;
  /** Cookie-cache lifetime in seconds. Default 300. */
  cookieCacheMaxAge?: number;
  /**
   * Copy Better Auth data into the app's shards as read-only `auth:*` tables (PLAN §22 L3, contracts.md "Cross-shard
   * replication"). `organization: true` (or `{ shard: "<kind>" }`, default `"org"`): `organization`, `member`,
   * `invitation`, `team` and `teamMember` rows go to the shard `<kind>:<organizationId>`, and the `user` row of every
   * member goes to each organization shard the user belongs to. Needs the `organization()` plugin.
   *
   * Each copied table has an index per reference, unique and indexed field (`by_userId`, `by_organizationId`, ...).
   * `<model>.indexes` adds the app's own, compound ones included, as `.index(name, fields)` does on an app table:
   *
   *   replicate: { organization: true, member: { indexes: { by_user_role: ["userId", "role"] } } }
   *
   * `organization` is both the switch and a model: its `indexes` are those of `auth:organization`. Changing indexes
   * needs no resync: each shard builds them over the rows it has.
   */
  replicate?: EmberAuthReplicate;
  /**
   * Who may write what with `ctx.authCommands` (docs/design/auth-commands.md §7, contracts.md "Auth commands").
   * `global:main` writes any row. The shard of an organization (`org:<id>`, or `replicate.organization.shard`'s kind)
   * writes that organization's rows, always. `system` lists the shard kinds that write any row, like `global:main`;
   * `userShard` names the kind of the per-user shards, each of which writes its user's own rows; `orgMemberUsers` lets an
   * organization's shard update its members' `user` rows, **and so any user's**, since it may create member rows too.
   */
  commands?: EmberAuthCommands;
  /**
   * Password-bearing endpoints of plugins Ember does not know (relative to `basePath`), so their passwords are hashed
   * and verified in the Worker like the built-in ones (`PASSWORD_RULES`; a rule here replaces a built-in one for the
   * same path). `hash`: body fields holding new passwords; `verify`: the body field holding a password to check and how
   * the Worker finds the stored hash (`by`: `"email"`, `"username"`, `"phoneNumber"` — read from the body field of that
   * name, or `keyField` — or `"session"`). Without a rule, such an endpoint hashes inside the single `Auth` Durable
   * Object (slow, serializes every auth request) or fails under `strictHashing`.
   *
   *   ember: { passwordRules: { "/my-plugin/sign-in": { verify: { field: "secret", by: "email" } } } }
   *
   * Plain data: the CLI embeds it in the Worker entry, so requests are routed without loading Better Auth.
   */
  passwordRules?: Record<string, PasswordRule>;
  /**
   * `user` fields that never leave the `Auth` Durable Object, besides the ones Better Auth marks `returned: false`: kept
   * out of the profile sync (`internal.users.sync`) and of the `auth:user` replica tables. For a plugin that stores a
   * secret on the user row. Each name must be a field of the user model (checked at codegen).
   */
  hiddenUserFields?: string[];
  /**
   * Ceiling, in milliseconds, on each outbound `fetch` Better Auth and its plugins make from the `Auth` Durable Object
   * (discovery, token exchange and JWKS of sso and genericOAuth, haveIBeenPwned, ...): past it the request fails with a
   * `TimeoutError` instead of holding that auth request until the client gives up. A plugin's own shorter timeout still
   * applies (jose's JWKS fetch: 5 s); a longer one is capped (the Stripe SDK's `timeout`, 80 s by default, when its
   * client uses the global fetch: raise this if a plugin needs more). Default 10000; `0` or `false` turns it off.
   * Nothing else in the isolate is affected (the Worker, other Durable Objects, actions).
   */
  fetchTimeoutMs?: number | false;
  /**
   * Worker-side `/token` renewal (docs/design/auth-refresh.md, contracts.md "Auth"). `mode: "worker"`: a client that
   * holds a grant (the `set-auth-grant` header of its last `/token` answer, sent back as `x-ember-grant`) gets its JWT
   * from the Worker, without the `Auth` Durable Object, while the DO's invalidation feed shows nothing changed for its
   * session and user; a revocation reaches the Worker within `feedMaxAge`. Absent or `mode: "do"`: every `/token` is
   * served by the DO, as before. Bump `claimsVersion` when a change to `claims` must reach tokens before
   * `reconfirmAfter`; list in `ignoreColumns` the columns no claim reads that the app writes often.
   */
  refresh?: RefreshSettings;
  /**
   * Wake the caller's tenant shard when an answer hands out a JWT (`/token`, `/get-session`): after a sign-in or a change of
   * the active organization, it is awake by the app's first query. `{ "<shard kind>": "<claim>" }`, as in
   * `shard: { org: fromAuth("org") }`; default `{ org: "org" }`, in an app that has the kind. `false`: never. It costs one
   * request to the shard, at most once per 30 s and shard in each Worker isolate, after the answer. A kind listed here is
   * woken for every user with the claim, which makes a shard that has never been used: list only kinds the app opens with.
   */
  prewarm?: false | Readonly<Record<string, string>>;
}

/** Options Ember owns; setting them in auth.config.ts is an error. */
export const INJECTED_OPTIONS = ["database", "secret", "secondaryStorage"] as const;

/**
 * Claims every Ember session's identity carries, whichever credential came (`sessionClaims`, `options.ts`): the Better Auth session id and the user's email, name and verification.
 */
export type SessionClaims = {
  /** Better Auth session id. */
  sid: string;
  email: string;
  name: string;
  emailVerified: boolean;
};
/** With the `organization()` plugin: the session's active organization (absent when none is active). */
export type OrganizationClaims = { org?: string };

type Expand<T> = { [K in keyof T]: T[K] };
type IdOf<E> = E extends { id: infer I } ? I : never;
/**
 * The plugin list has the plugin `Id`: one of its elements says so, or one's id is not a literal (a list typed
 * `BetterAuthPlugin[]`, a helper returning a widened plugin): it may be that plugin, and its claims are optional anyway.
 */
type HasPlugin<O, Id extends string> = O extends { plugins?: infer P }
  ? P extends ReadonlyArray<infer E>
    ? [Extract<E, { id: Id }>] extends [never]
      ? string extends IdOf<E>
        ? true
        : false
      : true
    : false
  : false;
/** `T` (nothing for a `never`: a `claims` that is, or only throws, a `todo()`) without the JWT registered names (`iss`, `exp`, ...) and `sid`, which `definePayload` drops (`refresh/claims.ts`). */
type WithoutRegistered<T> = [T] extends [never] ? {} : { [K in keyof T as K extends ReservedClaim ? never : K]: T[K] };
type CustomClaims<O> = O extends { ember?: { claims?: infer F } } ? ([F] extends [never] ? {} : F extends (...args: never) => infer R ? WithoutRegistered<Awaited<R>> : {}) : {};
/** The declared names of `T` (not those of an index signature). */
type KnownKeys<T> = keyof { [K in keyof T as string extends K ? never : number extends K ? never : symbol extends K ? never : K]: 0 };
/**
 * `Base` with `Custom` on top, as `jwt.definePayload` builds the token (`ember.claims`' result is spread last): a name
 * of both is the base's value (a `remoteAuth` identity without a JWT) or the custom one; the custom names alone are
 * optional (an index signature of `Custom` too).
 */
type WithCustom<Base, Custom, Over extends keyof Base = Extract<keyof Base, KnownKeys<Custom>>> = {
  [K in keyof Base]: K extends Over ? Base[K] | Custom[K & keyof Custom] : Base[K];
} & { [K in keyof Custom as K extends Over ? never : K]?: Custom[K] };

/**
 * The claims of an identity signed in with these options: `SessionClaims`, `org` with the organization plugin, and
 * what `ember.claims` returns. Every credential gives those (#651), but they stay optional: a JWT minted before a deploy
 * that added one lacks it, as does a session of a `remoteAuth` origin that has no `/token`. A custom claim that reuses a built-in name
 * (`email`) replaces it, so that name is typed as either.
 */
export type ClaimsOfOptions<O> = Expand<WithCustom<SessionClaims & (HasPlugin<O, "organization"> extends true ? OrganizationClaims : {}), CustomClaims<O>>>;

/**
 * The claims of the identities an `ember/auth.config.ts` signs in (`ClaimsOf<typeof authConfig>`): what codegen prints
 * in `_generated/claims.d.ts`, typing `ctx.auth.require().claims` and `fromAuth("...")`. `SessionClaims` for a config
 * that does not tell (plain Better Auth options).
 */
export type ClaimsOf<C> = C extends { readonly __claims?: infer K } ? Exclude<K, undefined> : SessionClaims;

export type EmberAuthConfig<O extends BetterAuthOptions = BetterAuthOptions, Claims = SessionClaims> = O & {
  ember?: EmberAuthExtras;
  /** Brand checked by the CLI so it can tell an Ember auth config from a random default export. */
  readonly __emberAuth: true;
  /** Type only (never set): the claims of the identities it signs in (`ClaimsOf`). */
  readonly __claims?: Claims;
};

export type DefineAuthInput = Omit<BetterAuthOptions, (typeof INJECTED_OPTIONS)[number]> & { ember?: EmberAuthExtras };

function defineAuthValue<const O extends DefineAuthInput>(options: O): EmberAuthConfig<O & BetterAuthOptions, ClaimsOfOptions<O>> {
  for (const k of INJECTED_OPTIONS) {
    if (k in (options as Record<string, unknown>)) {
      throw new Error(`defineAuth: "${k}" is managed by Ember (auth runs in the Auth Durable Object); remove it from auth.config.ts`);
    }
  }
  assertEmberExtras((options as { ember?: unknown }).ember);
  assertCookieNames(options);
  // In mode "worker", a `session.cookieCache.version` Better Auth would read as "1" is refused (it folds into `cv`).
  const refresh = refreshOptionsOf((options as { ember?: { refresh?: unknown; jwtTtl?: unknown } }).ember, "defineAuth");
  if (refresh?.mode === "worker") claimsVersionOf(refresh.claimsVersion, options, "defineAuth");
  const pluginIds = new Set<string>();
  for (const p of options.plugins ?? []) {
    if (pluginIds.has(p.id)) throw new Error(`defineAuth: plugin "${p.id}" is listed twice`);
    pluginIds.add(p.id);
  }
  if (((options as { ember?: { shards?: number } }).ember?.shards ?? 1) > 1) assertShardable(options);
  return Object.freeze({ ...options, __emberAuth: true as const }) as unknown as EmberAuthConfig<O & BetterAuthOptions, ClaimsOfOptions<O>>;
}

/**
 * A `session_token` cookie named as the cookie cache or one of its chunks (`<session_data>.<number>`) is not told from them:
 * Better Auth expires it with them and reads it as one of them. The project's name, which the default `session_data` begins
 * with, is not known here, so any name of that form counts.
 */
function assertCookieNames(options: DefineAuthInput): void {
  if (options.session?.cookieCache?.enabled === false) return;
  const { session_token: token, session_data: data } = options.advanced?.cookies ?? {};
  if (typeof token?.name !== "string") return;
  const name = token.name;
  const chunk = /^\s*[+-]?\d/.test(name.slice(name.lastIndexOf(".") + 1)) || name.endsWith(".");
  const clash = data?.name ? name === data.name || (chunk && name.startsWith(`${data.name}.`)) : name.endsWith(".session_data") || (chunk && name.includes(".session_data."));
  if (clash) throw new Error(`defineAuth: advanced.cookies.session_token.name "${name}" is also the name of ${chunk ? "a part of " : ""}the session_data cookie (${data?.name ? `"${data.name}"` : `"<project>.session_data"`}, whose parts are "….0", "….1"): the two would overwrite each other. Choose a name that does not continue it with a number, like "app.token"`);
}

/** Checks the parts of the `ember` block that are plain data (embedded in the Worker entry, read at codegen). */
function assertEmberExtras(ember: unknown): void {
  if (ember === undefined) return;
  if (typeof ember !== "object" || ember === null || Array.isArray(ember)) throw new Error("defineAuth: ember must be an object");
  const e = ember as Record<string, unknown>;
  if (e.passwordRules !== undefined) assertPasswordRules(e.passwordRules, "defineAuth: ember.passwordRules");
  const hidden = e.hiddenUserFields;
  if (hidden !== undefined && (!Array.isArray(hidden) || !hidden.every((f) => typeof f === "string" && f.length > 0))) {
    throw new Error('defineAuth: ember.hiddenUserFields must be an array of user field names, like ["pluginSecret"]');
  }
  commandClassesOf(e, "defineAuth");
  sessionSubscriptionOf(e, "defineAuth");
  fetchTimeoutMsOf(e.fetchTimeoutMs, "defineAuth");
  prewarmOf(e.prewarm, "defineAuth");
  refreshOptionsOf(e as { refresh?: unknown; jwtTtl?: unknown }, "defineAuth");
  if (e.shards !== undefined && !isAuthShardCount(e.shards)) throw new Error(`defineAuth: ember.shards must be a power of two from 1 to 64 (got ${String(e.shards)})`);
  if (e.locationHint !== undefined) {
    if (!LOCATION_HINTS.includes(e.locationHint as string)) throw new Error(`defineAuth: ember.locationHint must be one of ${LOCATION_HINTS.join(", ")}`);
    if ((e.shards ?? 1) === 1) throw new Error("defineAuth: ember.locationHint applies only with ember.shards > 1");
  }
}

/** Cloudflare's Durable Object location hints: `@freecorps/ember-server`'s `LOCATION_HINTS`, which the CLI's record check uses (a test holds them equal). */
const LOCATION_HINTS: readonly string[] = ["wnam", "enam", "sam", "weur", "eeur", "apac", "apac-ne", "apac-se", "oc", "afr", "me"];

/** The plugins §8 refuses at N > 1, with the reason the refusal gives. */
const UNSHARDABLE: Record<string, string> = {
  scim: "a group change spans users on many Auth shards in one transaction",
  "oauth-provider": "its authorization codes carry no shard tag",
  oidc: "its authorization codes carry no shard tag",
  "oidc-provider": "its authorization codes carry no shard tag",
  mcp: "its authorization codes carry no shard tag",
  "device-authorization": "a device code and its approving user need one owner",
  "oauth-proxy": "it forwards OAuth state Ember has not audited",
  "oauth-popup": "it forwards OAuth state Ember has not audited",
};
/** The plugin ids §8 audited for N > 1. */
const SHARDABLE = new Set(["organization", "admin", "two-factor", "passkey", "api-key", "sso", "magic-link", "email-otp", "phone-number", "username", "anonymous", "multi-session", "jwt", "bearer", "expo", "stripe", "siwe", "generic-oauth", "one-tap", "one-time-token", "custom-session", "have-i-been-pwned", "captcha", "open-api", "last-login-method", "additional-fields"]);

/** D-c10 (§8, §15 row 4): what `ember.shards` > 1 refuses. Nothing is checked at N = 1. */
export function assertShardable(options: DefineAuthInput): void {
  const refuse = (what: string, why: string) => new Error(`defineAuth: ${what} is not supported with ember.shards > 1 (${why}); see docs/design/auth-sharding.md §8`);
  for (const p of options.plugins ?? []) {
    if (UNSHARDABLE[p.id] !== undefined) throw refuse(`plugin "${p.id}"`, UNSHARDABLE[p.id]!);
    if (!SHARDABLE.has(p.id) && !isMissingPlugin(p.id)) throw refuse(`plugin "${p.id}"`, "not audited for Auth shards");
    if (p.id === "anonymous" && typeof (p as { options?: { generateRandomEmail?: unknown } }).options?.generateRandomEmail === "function") throw refuse('plugin "anonymous" with a custom generateRandomEmail', "a custom email generator is not audited across Auth shards");
  }
  if ((options as { advanced?: { database?: { generateId?: unknown } } }).advanced?.database?.generateId !== undefined) throw refuse("advanced.database.generateId", "ids carry their Auth shard's tag");
  if (usesNumericIds(options)) throw refuse("advanced.database.useNumberId", "ids carry their Auth shard's tag");
}

/** A valid `ember.fetchTimeoutMs` as milliseconds (0: no bound); anything else throws, so a typo never turns it off. */
function fetchTimeoutMsOf(t: unknown, who: string): number {
  if (t === undefined) return DEFAULT_FETCH_TIMEOUT_MS;
  if (t === false) return 0;
  if (typeof t === "number" && Number.isInteger(t) && t >= 0 && t <= MAX_FETCH_TIMEOUT_MS) return t;
  throw new Error(`${who}: ember.fetchTimeoutMs must be a whole number of milliseconds from 0 to ${MAX_FETCH_TIMEOUT_MS}, or false (0 and false turn the bound off)`);
}

/** Default `ember.fetchTimeoutMs`. */
export const DEFAULT_FETCH_TIMEOUT_MS = 10_000;
/** The longest `ember.fetchTimeoutMs` (a timer's limit: 2^31 - 1 ms, about 24.8 days). */
export const MAX_FETCH_TIMEOUT_MS = 2_147_483_647;

/**
 * The outbound fetch bound the `Auth` DO runs with (`ember.fetchTimeoutMs`): milliseconds, 0 for none. Checked again
 * here: a plain Better Auth options object (no `defineAuth`) with an `ember` block reaches the DO unvalidated.
 */
export function fetchTimeoutOf(config: unknown): number {
  return fetchTimeoutMsOf((config as { ember?: { fetchTimeoutMs?: unknown } } | null)?.ember?.fetchTimeoutMs, "auth");
}

/** The Worker's bindings and variables, as the `Auth` DO and the Worker see them. */
export type AuthEnv = Record<string, unknown>;

/**
 * `defineAuth((env) => ({...}))`: options that depend on the environment (a variable, a binding a hook writes to). Codegen
 * calls it with an empty `env` (the tables must not depend on it); the Worker and the `Auth` DO with their own.
 */
export type EmberAuthFactory<Claims = SessionClaims> = {
  readonly __emberAuth: true;
  readonly factory: (env: AuthEnv) => EmberAuthConfig;
  /** Type only (never set): the claims of the identities it signs in (`ClaimsOf`). */
  readonly __claims?: Claims;
};

export function defineAuth<const O extends DefineAuthInput>(build: (env: AuthEnv) => O): EmberAuthFactory<ClaimsOfOptions<O>>;
export function defineAuth<const O extends DefineAuthInput>(options: O): EmberAuthConfig<O & BetterAuthOptions, ClaimsOfOptions<O>>;
export function defineAuth(input: DefineAuthInput | ((env: AuthEnv) => DefineAuthInput)): EmberAuthConfig | EmberAuthFactory {
  if (typeof input === "function") {
    return Object.freeze({ __emberAuth: true as const, factory: (env: AuthEnv) => defineAuthValue(input(env)) });
  }
  return defineAuthValue(input);
}

/** True for `defineAuth(...)`'s value and function forms. */
export function isEmberAuthConfig(x: unknown): x is EmberAuthConfig | EmberAuthFactory {
  return typeof x === "object" && x !== null && (x as { __emberAuth?: unknown }).__emberAuth === true;
}

/**
 * The runtime's internal bindings, never handed to app code (the runtime's `appEnv`, D-r18 in
 * docs/design/replicated-snapshots.md): one `put` to the replicated tables' bucket would rewrite every target's copy.
 */
const INTERNAL_BINDINGS: ReadonlySet<PropertyKey> = new Set(["EMBER_REPLICAS"]);
const hideInternal: ProxyHandler<AuthEnv> = {
  get: (t, k, r) => (INTERNAL_BINDINGS.has(k) ? undefined : Reflect.get(t, k, r)),
  has: (t, k) => !INTERNAL_BINDINGS.has(k) && Reflect.has(t, k),
  ownKeys: (t) => Reflect.ownKeys(t).filter((k) => !INTERNAL_BINDINGS.has(k)),
  getOwnPropertyDescriptor: (t, k) => (INTERNAL_BINDINGS.has(k) ? undefined : Reflect.getOwnPropertyDescriptor(t, k)),
};

/** The options for `env`: the value form as is, the function form called with it. */
export function resolveAuthConfig(config: EmberAuthConfig | EmberAuthFactory | BetterAuthOptions, env: AuthEnv): EmberAuthConfig | BetterAuthOptions {
  if (!(isEmberAuthConfig(config) && "factory" in config && typeof config.factory === "function")) return config as EmberAuthConfig | BetterAuthOptions;
  // Always a live view (never `env` itself): the factory's hooks see every binding but the runtime's internal ones,
  // even one bound after this call.
  return config.factory(new Proxy(env, hideInternal));
}
