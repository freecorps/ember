import { DurableObject, env } from "cloudflare:workers";
import { emberAuth, type AuthDurableObject, type AuthRpc, type EmberAuth, type EmberAuthSettings } from "../src/worker.ts";
import type { InternalRefreshForTests } from "../src/refresh/test-flag.ts";
import { emberAuthLazy, type EmberAuthLazy } from "../src/lazy.ts";
import { withInternalRefreshForTests, withRotationDelayForTests } from "../src/refresh/test-flag.ts";
import { withTestShards, type AuthDeadline, type RouteTrace } from "../src/shards/flag.ts";
import { authStub } from "../src/stub.ts";
import { defineAuth, resolveAuthConfig, type AuthSession, type EmberAuthConfig } from "../src/define.ts";
import { authStaticSettings, secretOf, staticIssuer, staticSettingsOfResolved } from "../src/settings.ts";
import { shardedRefresh } from "../src/refresh/worker-path.ts";
import type { RemoteAnswer, RemoteOp } from "../src/shards/router.ts";
import { authBusy } from "../src/shards/reservations.ts";
import { apiKey } from "@better-auth/api-key";
import { apiKey as emberApiKey } from "../src/plugins.ts";
import { createAuthEndpoint, createAuthMiddleware, dispatchAuthEndpoint, getSession, sessionMiddleware } from "better-auth/api";
import { sso } from "@better-auth/sso";
import { expo } from "@better-auth/expo";
import type { BetterAuthPlugin } from "better-auth";
import { organization } from "better-auth/plugins";
import config, { mailbox, MEMBERSHIP_LIMIT, ORG_LIMIT } from "./auth.config.ts";
import passwordsConfig from "./passwords.config.ts";

export const userEvents: { event: string; email: unknown }[] = [];

export const auth = emberAuth(config, {
  project: "acme",
  // Any password hash/verify not precomputed by the Worker throws inside the DO.
  strictHashing: true,
  onUserChange(event, user) {
    userEvents.push({ event, email: user.email });
  },
});

export const Auth = auth.Auth;

/** No profile sync (an app without `users:sync`: the CLI wires no `onUserChange`): no user journal triggers. */
export const noSyncAuth = emberAuth(config, { project: "acme", binding: "AUTH_NOSYNC" });
export const NoSyncAuth = noSyncAuth.Auth;

/** How many times the lazy variant loaded the full implementation (Better Auth + the config). */
export const lazyLoads = { impl: 0, config: 0 };

/**
 * The generated Worker's form (`emberAuthLazy`): the same config, its own Auth DO (`AUTH_LAZY`), and the static
 * settings the CLI would embed (this config is the function form, for which the CLI embeds none: resolved here with
 * the test env instead). Requests with `x-lazy: 1` go through it.
 */
export const knownStatic = staticSettingsOfResolved(resolveAuthConfig(config, env as unknown as Record<string, unknown>));
export const lazyAuth = emberAuthLazy(
  async () => (lazyLoads.config++, { default: config }),
  { project: "acme", strictHashing: true, binding: "AUTH_LAZY", static: knownStatic },
  async () => (lazyLoads.impl++, import("../src/worker.ts")),
);
export const LazyAuth = lazyAuth.Auth;

/**
 * Worker-side refresh's key handoff (#217 b1): the same config with the internal test flag, in its own Auth DOs (full:
 * `AUTH_REFRESH`; lazy, `emberAuthLazy`'s forwarding: `AUTH_REFRESH_LAZY`). `AUTH_REFRESH`'s rotations wait 30 ms before
 * they mint (`withRotationDelayForTests`): two rotations at once would interleave without the DO's one-at-a-time chain.
 */
export const refreshAuth = emberAuth(config, withRotationDelayForTests(withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH" }), 30));
export const RefreshAuth = refreshAuth.Auth;
export const refreshLazy = emberAuthLazy(async () => ({ default: config }), withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH_LAZY", static: knownStatic }));
export const LazyRefreshAuth = refreshLazy.Auth;
/** The same, with a rotated auth secret bound (`EMBER_AUTH_SECRET_R1`): the re-wrap of D-b12 (`AUTH_REFRESH_R1`). */
export const ROTATED_SECRET = "rotated-secret-generation-1-rotated-secret-0123456789";
export const refreshRotatedAuth = emberAuth(config, withInternalRefreshForTests({ project: "acme", binding: "AUTH_REFRESH_R1" }));
export class RotatedRefreshAuth extends refreshRotatedAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_AUTH_SECRET_R1: ROTATED_SECRET });
  }
}

/**
 * An app that tries to turn the Worker-side refresh on through the public options (#217 A5): the settings key and an
 * `ember` key of the old name do nothing (`AUTH_PUBLIC_FLAG`).
 */
export const publicFlagAuth = emberAuth(
  defineAuth({ emailAndPassword: { enabled: true }, ember: { internalRefreshForTests: true } as never }),
  { project: "acme", binding: "AUTH_PUBLIC_FLAG", internalRefreshForTests: true, refresh: { mode: "worker" } } as unknown as EmberAuthSettings,
);
export const PublicFlagAuth = publicFlagAuth.Auth;

/**
 * The Worker's refresh paths in these tests wait on their fetches until those settle, and never take a running one as
 * lost: a cold read never races the machine's load, and a slow feed read never makes a second one start (#330). Nor is a
 * slow call of the colo cache a miss.
 */
const SETTLED_REFRESH_WAITS = { tierMs: 2 ** 31 - 1, coldMs: 2 ** 31 - 1, stuckMs: 2 ** 31 - 1, coloMs: 2 ** 31 - 1 };

/**
 * The feed (#217 b2), in its own Auth DO (`AUTH_FEED`, requests with `x-auth: feed` and the object's name in
 * `x-feed-name`): every boot reads its settings from `feedSwitch` (`withInternalRefreshForTests` getters), so a test
 * changes the mode, the claims version, `ignoreColumns`, the config (a new session column) or the clock between two boots
 * of the same object (`evictDurableObject`). `rebuild`: the next boot's config adds a required session column with no
 * default, which production `migrate({ destructive: true })` answers as it does: DROP + CREATE of the session table, its
 * rows and triggers gone, after the feed's first gap check. `beforeKeyPage`: awaited in `signingKey()` between the key
 * and its page.
 */
export const feedSwitch = {
  on: true,
  claimsVersion: 0 as string | number,
  claimsRollout: "auto" as number | "auto",
  reconfirmAfterMs: 24 * 3600_000,
  feedRetentionMs: 3600_000,
  ignoreColumns: {} as { user?: string[]; session?: string[] },
  /** Q12: the object issues grant bodies (`/get-session` served in the Worker). */
  getSession: false,
  column: false,
  rebuild: false,
  /** Added to `Date.now()` for the feed's clock (prune, safe point). */
  offset: 0,
  /**
   * The feed's clock frozen at this time when set (`feedNow`): the object's and its Workers' (`feedWorkerOf`). A test
   * moves it past A instead of sleeping, so a snapshot's age is the test's decision, never its machine's load (#330).
   */
  clock: undefined as number | undefined,
  beforeKeyPage: undefined as (() => Promise<void>) | undefined,
  /** b3: the config variant of the next object a test creates (`updateAge: 0`, `deferSessionRefresh`, api keys). */
  variant: undefined as Variant | undefined,
  /** b3: awaited inside `ember.claims` (a sign-out committing while `claims` awaits: the final check). */
  claimsHold: undefined as (() => Promise<void>) | undefined,
  /** Calls of `ember.claims` (a rerun calls it again). */
  claimsCalls: 0,
  /** b3: `ember.claims` also reads `user.image` (a claim on a column `ignoreColumns` leaves out: the drift check). */
  claimsImage: false,
  /** b4: `ember.claims` also returns this `sid` (an app claim of a name Ember owns: dropped). */
  claimsSid: undefined as string | undefined,
  /** b3, variant `nested`: the cookie header an app after-hook on `/token` reads another session with (`auth.api`-style dispatch). */
  nestedCookie: undefined as string | undefined,
  /** b3, variant `nested`: the after-hook's dispatch forwards `ctx.request` (the outer request) with `nestedCookie`'s credentials. */
  nestedForward: false,
  /** b3, variant `nested`: awaited by an app before-hook on `/token`, after the safe point and before the session read. */
  beforeHold: undefined as (() => Promise<void>) | undefined,
};
export const feedDefaults = { ...feedSwitch };
/** The feed's clock: `feedSwitch.clock` when set, else `Date.now()` + `feedSwitch.offset`. */
export const feedNow = () => feedSwitch.clock ?? Date.now() + feedSwitch.offset;
/**
 * Moves the feed's frozen clock `ms` forward. Throws when no test froze it (`feedSwitch.clock` unset): a missing freeze
 * fails here with this message, never as a NaN clock under every later age check.
 */
export function moveFeedClock(ms: number): void {
  if (feedSwitch.clock === undefined) throw new Error("moveFeedClock: the feed's clock is not frozen (set feedSwitch.clock first)");
  feedSwitch.clock += ms;
}
const feedFlag: InternalRefreshForTests = {
  get on() {
    return feedSwitch.on;
  },
  get claimsVersion() {
    return feedSwitch.claimsVersion;
  },
  get claimsRollout() {
    return feedSwitch.claimsRollout;
  },
  get reconfirmAfterMs() {
    return feedSwitch.reconfirmAfterMs;
  },
  get feedRetentionMs() {
    return feedSwitch.feedRetentionMs;
  },
  get ignoreColumns() {
    return feedSwitch.ignoreColumns;
  },
  get getSession() {
    return feedSwitch.getSession;
  },
  now: feedNow,
  beforeKeyPage: () => feedSwitch.beforeKeyPage?.(),
};
/**
 * The feed objects' config: the package's own, plus the writers of §3.1's table it lacks (`revokeSessionsOnPasswordReset`,
 * `changeEmail`); `columnConfig` adds a session column (`deviceLabel`): "a re-create with a new session column".
 */
const feedConfig = defineAuth((e) => {
  const c = resolveAuthConfig(config, e as Record<string, unknown>) as EmberAuthConfig;
  const claims = c.ember?.claims;
  if (!claims) throw new Error("test harness: auth.config.ts must define ember.claims (the feed config wraps it)");
  return {
    ...c,
    emailAndPassword: { ...c.emailAndPassword!, revokeSessionsOnPasswordReset: true },
    user: { ...c.user, changeEmail: { enabled: true, updateEmailWithoutVerification: true } },
    ember: {
      ...c.ember,
      claims: async (s) => {
        feedSwitch.claimsCalls++;
        await feedSwitch.claimsHold?.();
        return {
          ...(await claims(s)),
          ...(feedSwitch.claimsImage ? { img: (s.user as { image?: string | null }).image ?? null } : {}),
          ...(feedSwitch.claimsSid !== undefined ? { sid: feedSwitch.claimsSid } : {}),
        };
      },
    },
  };
});
/** b3's issuance variants of the feed config. */
const sessionVariant = (session: Record<string, unknown>) =>
  defineAuth((e) => {
    const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
    return { ...c, session: { ...c.session, ...session } };
  });
/** The api-key plugin with a second header and a custom getter that reads the bearer, keys of 32 alphanumerics (a session token's shape). */
export const API_KEY_HEADERS = ["x-api-key", "x-second-key"];
const bearerKey = (ctx: { headers?: Headers | undefined }) => {
  const h = ctx.headers?.get("authorization") ?? "";
  return h.toLowerCase().startsWith("bearer ") ? h.slice(7).trim() : (API_KEY_HEADERS.map((n) => ctx.headers?.get(n)).find(Boolean) ?? null);
};
const apiKeyConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  const alnum = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789";
  return {
    ...c,
    plugins: [
      ...(c.plugins ?? []).filter((p) => p.id !== "api-key"),
      apiKey({
        enableSessionForAPIKeys: true,
        apiKeyHeaders: API_KEY_HEADERS,
        defaultKeyLength: 32,
        customKeyGenerator: () => Array.from(crypto.getRandomValues(new Uint8Array(32)), (b) => alnum[b % alnum.length]).join(""),
        customAPIKeyGetter: bearerKey,
      }),
    ],
  };
});
/** Keys kept in the plugin's own `customStorage`: no row of theirs is in the Auth object's database. */
const apiKeyStoredConfig = defineAuth((e) => {
  const keyStorage = new Map<string, string>();
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  const customStorage = {
    get: (k: string) => keyStorage.get(k) ?? null,
    set: (k: string, v: string) => void keyStorage.set(k, v),
    delete: (k: string) => void keyStorage.delete(k),
    getAndDelete: (k: string) => {
      const v = keyStorage.get(k) ?? null;
      keyStorage.delete(k);
      return v;
    },
    increment: (k: string) => {
      const n = Number(keyStorage.get(k) ?? 0) + 1;
      keyStorage.set(k, String(n));
      return n;
    },
  };
  return { ...c, plugins: [...(c.plugins ?? []).filter((p) => p.id !== "api-key"), apiKey({ enableSessionForAPIKeys: true, storage: "secondary-storage", customStorage, customAPIKeyGetter: bearerKey })] };
});
const columnConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  return { ...c, session: { ...c.session, additionalFields: { deviceLabel: { type: "string", required: false } } } };
});
/** `rebuild`: a required session column with no default, which `migrate()` cannot add to a non-empty table. */
const requiredConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  return { ...c, session: { ...c.session, additionalFields: { deviceLabel: { type: "string", required: true } } } };
});
/**
 * #358: Better Auth's `disabledPaths` with `/token`, `/jwks` and `/sign-in/email`, as an app that turns them off after
 * grants were issued (`noToken` variant of the feed object; the same list on `feedWorkerOf(name, { disabled: true })`).
 */
export const DISABLED_PATHS = ["/token", "/jwks", "/sign-in/email"];
const disabledConfig = defineAuth((e) => ({ ...resolveAuthConfig(feedConfig, e as Record<string, unknown>), disabledPaths: DISABLED_PATHS }));
/** #358 B1: a plugin whose `init` adds `/token` to `disabledPaths` (Better Auth merges it with `defu`); the config shows none. */
const disablingPlugin = { id: "disable-token", init: () => ({ options: { disabledPaths: ["/token"] } }) };
const withDisablingPlugin = (base: ReturnType<typeof defineAuth>) =>
  defineAuth((e) => {
    const c = resolveAuthConfig(base, e as Record<string, unknown>);
    return { ...c, plugins: [...(c.plugins ?? []), disablingPlugin as never] };
  });
const pluginNoTokenConfig = withDisablingPlugin(feedConfig);
type Variant = "base" | "column" | "required" | "updateAge0" | "short" | "defer" | "apikey" | "apikeyStored" | "jwe" | "nested" | "replacer" | "apikeyReplacer" | "noToken" | "pluginNoToken" | "gsDisabledByInit";
/**
 * Q12 with #358's rule: a plugin whose `init` disables `/get-session`. Better Auth merges its options into the
 * context's (`defu`, arrays concatenated), so the config object, all the static probe reads, does not list it.
 */
const gsDisabledByInitConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  return { ...c, plugins: [...(c.plugins ?? []), { id: "disable-get-session", init: () => ({ options: { disabledPaths: ["/get-session"] } }) }] };
});
/** #320: a plugin whose `onRequest` replaces the `Request` (better-call hands the hooks the new one: nothing is captured). */
const replacing = (base: ReturnType<typeof defineAuth>) =>
  defineAuth((e) => {
    const c = resolveAuthConfig(base, e as Record<string, unknown>);
    return { ...c, plugins: [...(c.plugins ?? []), { id: "replace-request", onRequest: async (request: Request) => ({ request: new Request(request) }) }] };
  });
const replacerConfig = replacing(feedConfig);
/** An app after-hook that, on `/token`, reads another session through Better Auth's hook pipeline (as `auth.api.getSession` does). */
const nestedConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>);
  return {
    ...c,
    hooks: {
      ...c.hooks,
      before: createAuthMiddleware(async (ctx) => {
        if (ctx.path === "/token") await feedSwitch.beforeHold?.();
      }),
      after: createAuthMiddleware(async (ctx) => {
        if (ctx.path !== "/token" || !feedSwitch.nestedCookie) return;
        const forward = feedSwitch.nestedForward ? { request: ctx.request } : {};
        await dispatchAuthEndpoint(getSession(), { context: ctx.context, headers: new Headers({ cookie: feedSwitch.nestedCookie }), query: { disableCookieCache: true }, ...forward } as never);
      }),
    },
  };
});
const variantOf = (): Variant => feedSwitch.variant ?? (feedSwitch.rebuild ? "required" : feedSwitch.column ? "column" : "base");
const VARIANT_CONFIGS: Record<Variant, ReturnType<typeof defineAuth>> = {
  base: feedConfig,
  column: columnConfig,
  required: requiredConfig,
  updateAge0: sessionVariant({ updateAge: 0 }),
  /** Non-default `expiresIn` / `updateAge` (seconds, as Better Auth reads them): pins the units `slide` uses. */
  short: sessionVariant({ expiresIn: 3600, updateAge: 600 }),
  defer: sessionVariant({ deferSessionRefresh: true }),
  apikey: apiKeyConfig,
  apikeyStored: apiKeyStoredConfig,
  /** The JWE cookie-cache strategy (`cd` decrypts `session_data`). */
  jwe: sessionVariant({ cookieCache: { enabled: true, strategy: "jwe" } }),
  nested: nestedConfig,
  replacer: replacerConfig,
  /** #320 with api keys: the replacing plugin next to the api-key plugin. */
  apikeyReplacer: replacing(apiKeyConfig),
  noToken: disabledConfig,
  pluginNoToken: pluginNoTokenConfig,
  gsDisabledByInit: gsDisabledByInitConfig,
};
const feedFactories = new Map<string, EmberAuth>();
/** The `emberAuth` serving the feed object `name` (its Worker side: `fetch` routes to that object). */
export function feedAuthOf(name: string, variant: Variant = variantOf()): EmberAuth {
  const key = `${name}:${variant}`;
  let a = feedFactories.get(key);
  if (!a) {
    a = emberAuth(VARIANT_CONFIGS[variant], withInternalRefreshForTests({ project: "acme", binding: "AUTH_FEED", instance: name, strictHashing: true }, feedFlag));
    feedFactories.set(key, a);
  }
  return a;
}
/**
 * b5: `worker`-mode Workers (`ember.refresh`, `feedMaxAge` 2 s) in front of the feed object `name` (requests with
 * `x-auth: feed-worker` or `feed-worker-lazy` and `x-feed-name`), full and lazy (the CLI's static settings: Better
 * Auth never loads). Their static settings say "worker" whatever the object's mode, which `feedSwitch` decides at each
 * boot: a DO booted with the mode off under a Worker still in the mode (D-b8: a gradual deploy, a rollback).
 */
const workerFeedConfig = defineAuth((e) => {
  const c = resolveAuthConfig(feedConfig, e as Record<string, unknown>) as EmberAuthConfig;
  return { ...c, ember: { ...c.ember, refresh: { mode: "worker" as const, feedMaxAge: "2s" } } };
});
const disabledWorkerFeedConfig = defineAuth((e) => ({ ...resolveAuthConfig(workerFeedConfig, e as Record<string, unknown>), disabledPaths: DISABLED_PATHS }));
const pluginWorkerFeedConfig = withDisablingPlugin(workerFeedConfig);
/** A `disabledPaths` Better Auth cannot read (a number: its `.includes` throws). Only for Workers: the DO keeps its variant. */
const unreadableWorkerFeedConfig = defineAuth((e) => ({ ...resolveAuthConfig(workerFeedConfig, e as Record<string, unknown>), disabledPaths: 42 as unknown as string[] }));
const feedWorkers = new Map<string, { full: EmberAuth; lazy: EmberAuthLazy }>();
/**
 * Test knobs of the Worker refresh paths (the internal `testShards` flag at N = 1, where nothing else of it applies):
 * they wait on their fetches until those settle and never take a running one as lost, so a slow DO answer never turns
 * a decision into a fallback on a loaded machine; and they read the feed's clock (`feedNow`), the one the object's
 * pages are timed on, so a test moves a snapshot's age itself (#330). A test that wants production's waits builds its
 * own Worker without them.
 */
const FEED_WORKER_KNOBS = { shards: 1, refreshWaits: SETTLED_REFRESH_WAITS, refreshNow: feedNow };
/**
 * #358: `disabled`: the Workers of a config whose `disabledPaths` lists `DISABLED_PATHS`; `plugin`: of a config whose
 * plugin's `init` adds `/token` (the static settings cannot see it); `turnstile`: with `auth.turnstile` on (no secret
 * bound: a gated path answers the gate's 500 without a network call); `unreadable`: of a config whose `disabledPaths`
 * is a number.
 */
export function feedWorkerOf(name: string, o: { disabled?: boolean; plugin?: boolean; turnstile?: boolean; unreadable?: boolean } = {}): { full: EmberAuth; lazy: EmberAuthLazy } {
  const key = JSON.stringify([name, !!o.disabled, !!o.plugin, !!o.turnstile, !!o.unreadable]);
  let w = feedWorkers.get(key);
  if (!w) {
    const cfg = o.unreadable ? unreadableWorkerFeedConfig : o.plugin ? pluginWorkerFeedConfig : o.disabled ? disabledWorkerFeedConfig : workerFeedConfig;
    const base = withTestShards({ project: "acme", binding: "AUTH_FEED", instance: name, strictHashing: true, ...(o.turnstile ? { turnstile: true as const } : {}) }, FEED_WORKER_KNOBS);
    const known = staticSettingsOfResolved(resolveAuthConfig(cfg, env as unknown as Record<string, unknown>));
    w = {
      full: emberAuth(cfg, withInternalRefreshForTests(base, feedFlag)),
      lazy: emberAuthLazy(async () => ({ default: cfg }), withInternalRefreshForTests({ ...base, static: known }, feedFlag)),
    };
    feedWorkers.set(key, w);
  }
  return w;
}
type Inner = AuthDurableObject & { boot(): Promise<void> };
type InnerClass = new (ctx: DurableObjectState, env: Record<string, unknown>, o: { deferBoot: true }) => Inner;
const VARIANTS = Object.keys(VARIANT_CONFIGS) as Variant[];
export class FeedAuth extends DurableObject {
  inner!: Inner;
  constructor(ctx: DurableObjectState, e: Record<string, unknown>) {
    super(ctx, e as never);
    void ctx.blockConcurrencyWhile(async () => {
      const C = feedAuthOf("auth").Auth as unknown as new (...a: ConstructorParameters<InnerClass>) => Inner & { migrate(o?: object): Promise<void> };
      // Production's own destructive path (`migrate({ destructive: true })`: DROP + CREATE, no copy).
      class Rebuilding extends C {
        override async migrate(o?: object) {
          await super.migrate({ ...o, destructive: true });
        }
      }
      this.inner = new (feedSwitch.rebuild ? (Rebuilding as unknown as InnerClass) : (C as unknown as InnerClass))(ctx, e, { deferBoot: true });
      await this.inner.boot();
    });
  }
  override fetch(request: Request) {
    return this.inner.handle(request);
  }
}
// Every RPC of the Auth DO (`credentialHash`, `adminRevoke`, ...), of every config variant, forwarded to `inner`.
for (const v of VARIANTS) {
  for (let p: object | null = feedAuthOf("auth", v).Auth.prototype; p && p !== DurableObject.prototype; p = Object.getPrototypeOf(p)) {
    for (const k of Object.getOwnPropertyNames(p)) {
      if (k === "constructor" || k === "fetch" || k in FeedAuth.prototype || typeof Object.getOwnPropertyDescriptor(p, k)?.value !== "function") continue;
      Object.defineProperty(FeedAuth.prototype, k, {
        value(this: FeedAuth, ...a: unknown[]) {
          return (this.inner as unknown as Record<string, (...a: unknown[]) => unknown>)[k]!(...a);
        },
      });
    }
  }
}

/**
 * Auth shards (#217 c1) under the internal `testShards` flag: 4 shards of `AUTH_SHARDS` (`auth`, `auth:1`, … `auth:3`),
 * API keys as identities (a 33-character bearer must still reach the bearer plugin), requests with `x-auth: shards`
 * (full) or `shards-lazy` (`emberAuthLazy`, the same objects). `AUTH_SHARDS_N1`: the flag at N = 1, which installs
 * nothing.
 */
export const SHARDS_PLACE_KEY = "5a".repeat(32);
/** Every Auth RPC of `AUTH_SHARDS` (and `AUTH_SHARDS_RL`), with the shard it reached (#217 c4a: by counter, #376 A2). */
export const SHARDS_RPCS: Array<[shard: number, method: string]> = [];
/**
 * #217 c5b1's tests (test/org-refs.test.ts): while `of` is set, its answer ends a membership flush or a wait for D-96's
 * lock instead of their 2 s (the flag's `deadline`), so the test decides when a hanging home's send or a wait fails.
 */
export const SHARDS_DEADLINE: { of?: (of: AuthDeadline) => Promise<unknown> | undefined } = {};
/** #217 c5b3's walk (§6.9): every adapter operation each shard's router routed, while `on` is set. */
export const SHARDS_ROUTES: { on?: (shard: number, t: RouteTrace) => void } = {};
const shardsFlag = {
  shards: 4,
  placeKey: SHARDS_PLACE_KEY,
  locationHint: "weur",
  observeRpc: (shard: number, method: string) => void SHARDS_RPCS.push([shard, method]),
  deadline: (of: AuthDeadline) => SHARDS_DEADLINE.of?.(of),
  observeRoutes: (shard: number, t: RouteTrace) => SHARDS_ROUTES.on?.(shard, t),
};
/**
 * Shards whose RPC `getJwks` (or `consume`, `credentialHash`, `authStatus`, `adminUsersPage`) throws, as an unreachable shard would
 * (#217 c4a's `/jwks`, limiter and timing pad tests; c6a's status; c6b's user list).
 */
export const SHARDS_DOWN: { getJwks: Set<number>; consume: Set<number>; credentialHash: Set<number>; authStatus: Set<number>; adminUsersPage: Set<number> } = {
  getJwks: new Set(),
  consume: new Set(),
  credentialHash: new Set(),
  authStatus: new Set(),
  adminUsersPage: new Set(),
};
/**
 * #217 c6c's key operations (test/shards-keys.test.ts): how shard k's `rotateJwks` fails. `before`: it throws before
 * rotating, as an unreachable shard would; `after`: it rotates, then throws, as an answer lost on the way back would;
 * `unconfirmed`: it runs a plain rotation for an emergency, as an older Auth DO that ignores the option would.
 */
export const SHARDS_ROTATE = new Map<number, "before" | "after" | "unconfirmed">();
/** The test config with Ember's `apiKey` (D-71): at N > 1 one imported from `@better-auth/api-key` is refused. */
/**
 * #217 c2's workerd tests (test/directory.test.ts): a test may set `globalThis[DIRECTORY_USER_HOOK]` (run before a
 * user row is created, between the request's grant and its commit) and `globalThis[DIRECTORY_DELIVER_HOOK]` (run
 * before a shard applies a queue delivery, with that shard's index, so it can refuse or hold one). The Durable Objects share the tests' isolate.
 */
export const DIRECTORY_USER_HOOK = Symbol.for("ember.test.directoryUserHook");
export const DIRECTORY_DELIVER_HOOK = Symbol.for("ember.test.directoryDeliverHook");
/**
 * #217 c5b1's flush tests: `globalThis[DIRECTORY_ALARM_HOOK]`, called with each alarm's shard before it runs; when it
 * answers true the alarm does nothing (workerd fires due alarms on its own: a test that must hold a pair still holds it).
 */
export const DIRECTORY_ALARM_HOOK = Symbol.for("ember.test.directoryAlarmHook");
/**
 * #372's alarm invariant (test/alarm-invariant.ts): `globalThis[SHARDS_ALARM_RUN_HOOK]`, told inside the handler as each
 * alarm run of an `AUTH_SHARDS` shard starts and as it ends (after the Auth class's own alarm returned or threw, so
 * after its re-arm), for an alarm workerd fires (`fired`: workerd passes its `AlarmInvocationInfo`) and for one a test
 * runs (`runDurableObjectAlarm` passes none). Awaited: a test may hold a run at its start.
 */
export const SHARDS_ALARM_RUN_HOOK = Symbol.for("ember.test.shardsAlarmRunHook");
export type AlarmRun = { shard: number | undefined; fired: boolean; retry?: boolean; storage: DurableObjectStorage; error?: unknown };
export type AlarmRunHook = { start?(run: AlarmRun): unknown; end?(run: AlarmRun): unknown };
/** D-96's test: `globalThis[SHARDS_REMOTE_HOOK]`, awaited with each `remote` and its shard before it is served. */
export const SHARDS_REMOTE_HOOK = Symbol.for("ember.test.shardsRemoteHook");
/** #217 c5b3's accept races: `globalThis[SHARDS_REFADD_HOOK]`, awaited with each `refAdd` a home receives, and its shard. */
export const SHARDS_REFADD_HOOK = Symbol.for("ember.test.shardsRefAddHook");
/** #596's accept race: `globalThis[SHARDS_ACCEPT_HOOK]`, awaited in the app's `beforeAcceptInvitation`, after Ember's check. */
export const SHARDS_ACCEPT_HOOK = Symbol.for("ember.test.shardsAcceptHook");
/** #217 c5b3's redirect race: `globalThis[SHARDS_HANDLE_HOOK]`, awaited with each request a shard is sent, and its shard. */
export const SHARDS_HANDLE_HOOK = Symbol.for("ember.test.shardsHandleHook");
const testHooks = globalThis as unknown as Record<symbol, ((a: unknown, shard?: number) => unknown) | undefined>;
export const SHARDS_GOOGLE_CLIENT_ID = "ember-shards.apps.googleusercontent.com";
const shardsConfig = defineAuth((e) => {
  const c = resolveAuthConfig(config, e as Record<string, unknown>) as EmberAuthConfig;
  const create = c.databaseHooks?.user?.create;
  return {
    ...c,
    // #217 c4a: Expo's authorization proxy across shards (test/shards-routing.test.ts); the organization with teams, so
    // the walk (test/shards-walk.test.ts) serves the team rows (review B-6 on #381).
    plugins: [
      ...(c.plugins ?? []).map((p) =>
        p.id === "api-key"
          ? emberApiKey({ enableSessionForAPIKeys: true })
          : p.id === "organization"
            ? organization({
                teams: { enabled: true },
                organizationHooks: { beforeAcceptInvitation: async (d) => void (await testHooks[SHARDS_ACCEPT_HOOK]?.(d)) },
                async sendInvitationEmail(data) {
                  mailbox.push({ kind: "invite", email: data.email, token: data.id });
                },
                get organizationLimit() {
                  return ORG_LIMIT.n;
                },
                // bench/org-full.ts (#217 c5b3): 1,000 members; Better Auth's default (100) otherwise.
                get membershipLimit() {
                  return MEMBERSHIP_LIMIT.n;
                },
              })
            : p,
      ),
      expo(),
    ] as BetterAuthPlugin[],
    trustedOrigins: ["myapp://"],
    // #217 c3a's OAuth callbacks across shards (test/router.test.ts): Google's token endpoint is faked there.
    socialProviders: { ...c.socialProviders, google: { clientId: SHARDS_GOOGLE_CLIENT_ID, clientSecret: "shards-google-secret" } },
    databaseHooks: {
      ...c.databaseHooks,
      user: {
        ...c.databaseHooks?.user,
        create: {
          ...create,
          async before(user: never, ctx: never) {
            await testHooks[DIRECTORY_USER_HOOK]?.(user);
            return create?.before?.(user, ctx);
          },
        },
      },
    },
  } as EmberAuthConfig;
});
export const shardsAuth = emberAuth(shardsConfig, withTestShards({ project: "acme", binding: "AUTH_SHARDS", apiKeys: true }, shardsFlag));
/** Which shard of `ns` an Auth DO is (the tests' `SHARDS_DOWN`). */
const shardIndex = (ctx: DurableObjectState, ns: DurableObjectNamespace) => [0, 1, 2, 3].find((k) => ns.idFromName(k === 0 ? "auth" : `auth:${k}`).equals(ctx.id));
export class ShardsAuth extends shardsAuth.Auth {
  readonly #k: number | undefined;
  constructor(ctx: DurableObjectState, e: Record<string, unknown>) {
    super(ctx, e as never);
    this.#k = shardIndex(ctx, e.AUTH_SHARDS as DurableObjectNamespace);
  }
  override async alarm(info?: AlarmInvocationInfo, running?: number | null): Promise<void> {
    if (testHooks[DIRECTORY_ALARM_HOOK]?.(undefined, this.#k) === true) return;
    const hook = (globalThis as unknown as Record<symbol, AlarmRunHook | undefined>)[SHARDS_ALARM_RUN_HOOK];
    const run: AlarmRun = { shard: this.#k, fired: info !== undefined, retry: info?.isRetry === true, storage: this.ctx.storage };
    await hook?.start?.(run);
    try {
      // The Auth class's own alarm (typed optional on `DurableObject`).
      await (shardsAuth.Auth.prototype as unknown as { alarm(i?: AlarmInvocationInfo, r?: number | null): Promise<void> }).alarm.call(this, info, running);
    } catch (e) {
      run.error = e;
      throw e;
    } finally {
      await hook?.end?.(run);
    }
  }
  override async remote(m: Parameters<InstanceType<typeof shardsAuth.Auth>["remote"]>[0]) {
    await testHooks[SHARDS_REMOTE_HOOK]?.(m, this.#k);
    return super.remote(m);
  }
  override async deliver(m: Parameters<InstanceType<typeof shardsAuth.Auth>["deliver"]>[0]): Promise<number> {
    await testHooks[DIRECTORY_DELIVER_HOOK]?.(m, this.#k);
    return super.deliver(m);
  }
  override async handle(...a: Parameters<InstanceType<typeof shardsAuth.Auth>["handle"]>) {
    await testHooks[SHARDS_HANDLE_HOOK]?.(a[0], this.#k);
    return super.handle(...a);
  }
  override async refAdd(m: Parameters<InstanceType<typeof shardsAuth.Auth>["refAdd"]>[0]) {
    await testHooks[SHARDS_REFADD_HOOK]?.(m, this.#k);
    return super.refAdd(m);
  }
  override async getJwks() {
    if (this.#k !== undefined && SHARDS_DOWN.getJwks.has(this.#k)) throw new Error(`test: Auth shard ${this.#k} is down`);
    return super.getJwks();
  }
  override async rotateJwks(o?: Parameters<InstanceType<typeof shardsAuth.Auth>["rotateJwks"]>[0]) {
    const fail = this.#k === undefined ? undefined : SHARDS_ROTATE.get(this.#k);
    if (fail === "before") throw new Error(`test: Auth shard ${this.#k} is down`);
    if (fail === "unconfirmed") return super.rotateJwks({});
    const r = await super.rotateJwks(o);
    if (fail === "after") throw new Error(`test: Auth shard ${this.#k}'s answer was lost`);
    return r;
  }
  override async credentialHash(...args: Parameters<InstanceType<typeof shardsAuth.Auth>["credentialHash"]>) {
    if (this.#k !== undefined && SHARDS_DOWN.credentialHash.has(this.#k)) throw new Error(`test: Auth shard ${this.#k} is down`);
    return super.credentialHash(...args);
  }
  override async authStatus() {
    if (this.#k !== undefined && SHARDS_DOWN.authStatus.has(this.#k)) throw new Error(`test: Auth shard ${this.#k} is down`);
    return super.authStatus();
  }
  override async adminUsersPage(o: Parameters<InstanceType<typeof shardsAuth.Auth>["adminUsersPage"]>[0]) {
    if (this.#k !== undefined && SHARDS_DOWN.adminUsersPage.has(this.#k)) throw new Error(`test: Auth shard ${this.#k} is down`);
    return super.adminUsersPage(o);
  }
}
export const shardsLazy = emberAuthLazy(async () => ({ default: shardsConfig }), withTestShards({ project: "acme", binding: "AUTH_SHARDS", apiKeys: true, static: knownStatic }, shardsFlag));
/**
 * #217 c4a: Workers whose config disables `/ok` (#358's forward-as-is branch, the one every path takes under an unreadable
 * `disabledPaths`) on the same 4 shards (`x-auth: shards-disabled`, `shards-disabled-lazy`): a client's routing headers
 * never reach a shard there either (gotcha 23, test/shards-routing.test.ts). The shards' own config serves `/ok`.
 */
const shardsDisabledConfig = defineAuth((e) => ({ ...resolveAuthConfig(shardsConfig, e as Record<string, unknown>), disabledPaths: ["/ok"] }) as EmberAuthConfig);
export const shardsDisabledAuth = emberAuth(shardsDisabledConfig, withTestShards({ project: "acme", binding: "AUTH_SHARDS", apiKeys: true }, shardsFlag));
export const shardsDisabledLazy = emberAuthLazy(
  async () => ({ default: shardsDisabledConfig }),
  withTestShards({ project: "acme", binding: "AUTH_SHARDS", apiKeys: true, static: staticSettingsOfResolved(resolveAuthConfig(shardsDisabledConfig, env as unknown as Record<string, unknown>)) }, shardsFlag),
);
export const shardsN1Auth = emberAuth(config, withTestShards({ project: "acme", binding: "AUTH_SHARDS_N1" }, { shards: 1 }));
/**
 * `AUTH_SHARDS`' own config with the flag off (`AUTH_SHARDS_OFF`, test/shards.test.ts's DDL baseline at N > 1): the
 * shards' config adds organization teams (review B-6 on #381), whose tables the base config has not.
 */
export const shardsOffAuth = emberAuth(shardsConfig, { project: "acme", binding: "AUTH_SHARDS_OFF", apiKeys: true });
export const ShardsOffAuth = shardsOffAuth.Auth;
export const ShardsN1Auth = shardsN1Auth.Auth;
/** #217 c4a: the limiter's defaults (#285) on 4 shards (`AUTH_SHARDS_RL`, `x-auth: shards-rl`): `rl:` keys routed (D-c9). */
const shardsRlFlag = { ...shardsFlag, placeKey: "3d".repeat(32) };
export const shardsRlAuth = emberAuth(defineAuth({ emailAndPassword: { enabled: true } }), withTestShards({ project: "rl", binding: "AUTH_SHARDS_RL" }, shardsRlFlag));
export class ShardsRateLimitAuth extends shardsRlAuth.Auth {
  readonly #k: number | undefined;
  constructor(ctx: DurableObjectState, e: Record<string, unknown>) {
    super(ctx, e as never);
    this.#k = shardIndex(ctx, e.AUTH_SHARDS_RL as DurableObjectNamespace);
  }
  override async consume(m: Parameters<InstanceType<typeof shardsRlAuth.Auth>["consume"]>[0]) {
    if (this.#k !== undefined && SHARDS_DOWN.consume.has(this.#k)) throw new Error(`test: Auth shard ${this.#k} is down`);
    return super.consume(m);
  }
}

/**
 * #217 c4b: Worker refresh on 4 Auth shards (`AUTH_SHARDS_REFRESH`, `x-auth: shards-refresh` and `shards-refresh-lazy`,
 * test/refresh-shards.test.ts): `AUTH_SHARDS`' config with `ember.refresh` mode "worker" (feedMaxAge 2 s), every RPC
 * counted with the shard it reached in `SHARDS_REFRESH_RPCS`, every `remote` op a shard received recorded in
 * `SHARDS_REFRESH_REMOTES` (with the token it carried), and `POST /test/touch`, a session's endpoint that writes another
 * user's row (`{ userId }`) and the session's own.
 */
export const SHARDS_REFRESH_PLACE_KEY = "4e".repeat(32);
export const SHARDS_REFRESH_RPCS: Array<[shard: number, method: string]> = [];
export const SHARDS_REFRESH_REMOTES: Array<{ to: number; op: string; reset: string | null }> = [];
/** Shards whose answer to a write that carries a token is lost after the write commits (review A m2). */
export const SHARDS_REFRESH_LOSE = new Set<number>();
/** #407 round 2: the flag's seeded bug while `of` is set (`busy-no-reset`). */
export const SHARDS_REFRESH_SEED: { of?: "busy-no-reset" } = {};
const shardsRefreshFlag = {
  shards: 4,
  placeKey: SHARDS_REFRESH_PLACE_KEY,
  locationHint: "weur",
  observeRpc: (shard: number, method: string) => void SHARDS_REFRESH_RPCS.push([shard, method]),
  refreshWaits: SETTLED_REFRESH_WAITS,
  seeded: () => SHARDS_REFRESH_SEED.of,
};
const touch = {
  id: "test-touch",
  endpoints: {
    touch: createAuthEndpoint("/test/touch", { method: "POST", use: [sessionMiddleware] }, async (c) => {
      const { userId } = c.body as { userId: string };
      await c.context.internalAdapter.updateUser(userId, { name: `T ${Date.now()}` });
      await c.context.internalAdapter.updateSession(c.context.session.session.token, { activeTeamId: `touch-${Date.now()}` });
      return c.json({ ok: true });
    }),
    /** The internal headers that a request still has when Better Auth gets it. */
    headers: createAuthEndpoint("/test/headers", { method: "GET", requireHeaders: true }, async (c) => c.json([...c.headers.keys()].filter((h) => h.startsWith("x-ember-auth")))),
    // #407 round 2: the session's own row written (a refresh reset), then an AUTH_BUSY a library swallows, or throws.
    touchBusy: createAuthEndpoint("/test/touch-busy", { method: "POST", use: [sessionMiddleware] }, async (c) => {
      await c.context.internalAdapter.updateSession(c.context.session.session.token, { activeTeamId: `busy-${Date.now()}` });
      const e = authBusy("test: a library's AUTH_BUSY after a committed write");
      if ((c.body as { thrown?: boolean }).thrown) throw e;
      return c.json({ ok: true });
    }),
  },
} satisfies BetterAuthPlugin;
const shardsRefreshConfig = defineAuth((e) => {
  const c = resolveAuthConfig(shardsConfig, e as Record<string, unknown>) as EmberAuthConfig;
  return { ...c, plugins: [...(c.plugins ?? []), touch], ember: { ...c.ember, refresh: { mode: "worker" as const, feedMaxAge: "2s" } } } as EmberAuthConfig;
});
export const shardsRefreshAuth = emberAuth(shardsRefreshConfig, withTestShards({ project: "acme", binding: "AUTH_SHARDS_REFRESH", apiKeys: true }, shardsRefreshFlag));
export class ShardsRefreshAuth extends shardsRefreshAuth.Auth {
  readonly #k: number | undefined;
  constructor(ctx: DurableObjectState, e: Record<string, unknown>) {
    super(ctx, e as never);
    this.#k = shardIndex(ctx, e.AUTH_SHARDS_REFRESH as DurableObjectNamespace);
  }
  override async remote(m: RemoteOp): Promise<RemoteAnswer> {
    SHARDS_REFRESH_REMOTES.push({ to: this.#k ?? -1, op: m.op, reset: typeof m.reset === "string" ? m.reset : null });
    const a = await super.remote(m);
    if (typeof m.reset === "string" && this.#k !== undefined && SHARDS_REFRESH_LOSE.has(this.#k)) throw new Error(`test: the answer of Auth shard ${this.#k} is lost`);
    return a;
  }
}
/**
 * The Worker's per-shard refresh paths of `AUTH_SHARDS_REFRESH` (the same objects `shardsRefreshAuth` uses: one path
 * per isolate and key), or with `isolate` another isolate's (its own paths, no key fetched yet, over the same colo
 * entries): `/__test/shards-refresh-deliver` sends a request to a shard through them, past the routing table, as the
 * router would once c5a routes it (accept-invitation for a member homed elsewhere).
 */
export function shardsRefreshPaths(isolate?: string) {
  const settings = shardsRefreshAuth.staticSettings.refresh!;
  return shardedRefresh({ binding: "AUTH_SHARDS_REFRESH", instance: "auth" }, 4, {
    project: "acme",
    basePath: "/api/auth",
    settings: isolate ? ({ ...settings, isolate } as typeof settings) : settings,
    issuer: (e) => staticIssuer({ env: e, config: shardsRefreshAuth.staticSettings }),
    secret: (e) => secretOf({}, e),
    stub: (e, k) => authStub<AuthRpc>(e, "AUTH_SHARDS_REFRESH", "auth", { shard: k, observe: (m) => shardsRefreshFlag.observeRpc(k, m) }),
    waits: SETTLED_REFRESH_WAITS,
  });
}
export const shardsRefreshLazy = emberAuthLazy(
  async () => ({ default: shardsRefreshConfig }),
  withTestShards({ project: "acme", binding: "AUTH_SHARDS_REFRESH", apiKeys: true, static: staticSettingsOfResolved(resolveAuthConfig(shardsRefreshConfig, env as unknown as Record<string, unknown>)) }, shardsRefreshFlag),
);

/**
 * #217 c3b's re-run in workerd (test/rerun.test.ts): 2 shards of `AUTH_RERUN` (requests with `x-auth: rerun`), the test
 * config with organization teams and SSO (IdP-initiated SAML; the test adds its providers to `RERUN_SSO`, the plugin's
 * `defaultSSO`, before the shards boot).
 */
export const RERUN_PLACE_KEY = "7c".repeat(32);
export const RERUN_SSO: Array<Record<string, unknown>> = [];
const rerunConfig = defineAuth((e) => {
  const c = resolveAuthConfig(config, e as Record<string, unknown>) as EmberAuthConfig;
  const plugins = (c.plugins ?? []).map((p) =>
    p.id === "api-key" ? emberApiKey({ enableSessionForAPIKeys: true })
    : p.id === "organization" ? organization({ teams: { enabled: true }, async sendInvitationEmail(data) { mailbox.push({ kind: "invite", email: data.email, token: data.id }); } })
    : p,
  );
  return { ...c, plugins: [...plugins, sso({ defaultSSO: RERUN_SSO as never, saml: { allowIdpInitiated: true } })] } as EmberAuthConfig;
});
/** Every transaction the two shards' routers ran, as they ended: the load test counts its re-runs (review A2 on #376). */
export const RERUN_TRANSACTIONS: Array<{ shard: number; flow: string | undefined; runs: number; committed: boolean }> = [];
/**
 * While `of` is set, its answer ends a wait of the two shards on each other instead of their 2 s (the flag's `deadline`): 40 requests at
 * once in one isolate take that long on a slow machine (#1141).
 */
export const RERUN_DEADLINE: { of?: (of: AuthDeadline) => Promise<unknown> | undefined } = {};
export const rerunAuth = emberAuth(
  rerunConfig,
  withTestShards({ project: "acme", binding: "AUTH_RERUN", apiKeys: true }, { shards: 2, placeKey: RERUN_PLACE_KEY, locationHint: "weur", observeTransactions: (shard, t) => void RERUN_TRANSACTIONS.push({ shard, ...t }), deadline: (of) => RERUN_DEADLINE.of?.(of) }),
);
export const RerunAuth = rerunAuth.Auth;

/**
 * #217 c6d: the public option, no test flag (`ember.shards: 2` with a hint; `EMBER_AUTH_PLACE_KEY` from the test vars)
 * on `AUTH_OPTION`, both entry points (test/shards-option.test.ts).
 */
export const optionConfig = defineAuth({ emailAndPassword: { enabled: true }, ember: { shards: 2, locationHint: "weur" } });
export const optionAuth = emberAuth(optionConfig, { project: "acme", binding: "AUTH_OPTION" });
export const optionLazy = emberAuthLazy(async () => ({ default: optionConfig }), { project: "acme", binding: "AUTH_OPTION", static: authStaticSettings(optionConfig)! });
export const OptionAuth = optionAuth.Auth;

/**
 * B-1 on #420: a build at `ember.shards: 4` deployed without `ember deploy` (an older CLI, wrangler) over an environment
 * at 2: the Worker's `EMBER_AUTH_SHARDS` is `skewRecord.value` (the old record, or none), on `AUTH_SKEW`.
 */
export const skewRecord: { value: string | undefined } = { value: "2@weur" };
const skewEnv = new Proxy(env as unknown as Record<string, unknown>, { get: (t, p) => (p === "EMBER_AUTH_SHARDS" ? skewRecord.value : Reflect.get(t, p)) });
const skewConfig = defineAuth({ emailAndPassword: { enabled: true }, ember: { shards: 4, locationHint: "weur" } });
export const skewAuth = emberAuth(skewConfig, { project: "acme", binding: "AUTH_SKEW", env: skewEnv as never });
/** The same build's lazy entry (the generated Worker's), whose routing checks the var too (review B m-B2 on #420). */
export const skewLazy = emberAuthLazy(async () => ({ default: skewConfig }), { project: "acme", binding: "AUTH_SKEW", env: skewEnv as never, static: authStaticSettings(skewConfig)! });
export const SkewAuth = skewAuth.Auth;

/** The test config with no `ember.claims`: an app that pays nothing for them (#651), in its own object (`AUTH_PLAIN`). */
export const plainConfig = defineAuth((e) => {
  const c = resolveAuthConfig(config, e as Record<string, unknown>) as EmberAuthConfig;
  const { claims: _claims, ...ember } = c.ember ?? {};
  return { ...c, ember } as EmberAuthConfig;
});
export const plainAuth = emberAuth(plainConfig, { project: "acme", binding: "AUTH_PLAIN", apiKeys: true });
export const PlainAuth = plainAuth.Auth;
/** The same Worker side over `Auth`'s object, whose cookies it signs alike: how a Worker without `ember.claims` verifies them. */
export const plainVerifier = emberAuth(plainConfig, { project: "acme" });
export const plainStatic = staticSettingsOfResolved(resolveAuthConfig(plainConfig, env as unknown as Record<string, unknown>));

/** `ember.claims` as a test sets it (test/claims.test.ts), on one Auth object and on two Auth shards. */
export const claimsSwitch: { claims: (s: AuthSession) => Record<string, unknown> | Promise<Record<string, unknown>> } = { claims: () => ({}) };
const claimsConfig = (shards: { shards: number; locationHint: string } | undefined) =>
  defineAuth({
    emailAndPassword: { enabled: true },
    rateLimit: { enabled: false },
    user: { additionalFields: { role: { type: "string", required: false, input: false }, note: { type: "string", required: false, input: false, returned: false } } },
    plugins: [organization(), emberApiKey({ enableSessionForAPIKeys: true })],
    ember: { claims: (s) => claimsSwitch.claims(s), fetchTimeoutMs: 100, ...shards },
  });
export const claimsAuth = emberAuth(claimsConfig(undefined), { project: "acme", binding: "AUTH_CLAIMS", apiKeys: true });
export const ClaimsAuth = claimsAuth.Auth;
export const claimsShardsAuth = emberAuth(claimsConfig({ shards: 2, locationHint: "weur" }), { project: "acme", binding: "AUTH_CLAIMS_SHARDS", apiKeys: true });
export const ClaimsShardsAuth = claimsShardsAuth.Auth;

/** What the passwords Auth DO's profile hook received (hidden fields must not be there). */
export const pwUserEvents: { event: string; user: Record<string, unknown> }[] = [];

/**
 * Password endpoints of plugins (`passwords.config.ts`: username, phone number, a third-party plugin declared through
 * `ember.passwordRules`), in their own Auth DO (`AUTH_PW`) with `strictHashing`. Requests with `x-auth: pw` go through
 * `emberAuth`, with `x-auth: pw-lazy` through `emberAuthLazy` with the static settings the CLI would embed (same DO).
 */
export const pwAuth = emberAuth(passwordsConfig, {
  project: "pw",
  binding: "AUTH_PW",
  strictHashing: true,
  onUserChange(event, user) {
    pwUserEvents.push({ event, user });
  },
});
export const PwAuth = pwAuth.Auth;
export const pwStatic = authStaticSettings(passwordsConfig);
export const pwLazy = emberAuthLazy(async () => ({ default: passwordsConfig }), { project: "pw", strictHashing: true, binding: "AUTH_PW", static: pwStatic });

/**
 * Better Auth's rate limiter with Ember's defaults (#285): a config that says nothing about `rateLimit`, in its own Auth
 * DO (`AUTH_RL`, requests with `x-auth: rl`). This harness sets no `EMBER_ENV`, as a Worker that embeds the runtime may
 * not: the deployed default. The same config:
 * - `AUTH_RL_LOCAL` (`x-auth: rl-local`): under `ember dev` (`EMBER_LOCAL_DEV=1`, what `startLocal` sets);
 * - `AUTH_RL_NAMED` (`x-auth: rl-named`): a deployed environment named `local` (`EMBER_ENV=local` and nothing else);
 * - `AUTH_RL_LAZY` (`x-auth: rl-lazy`): the generated Worker's form, `emberAuthLazy`.
 */
const rateLimitConfig = defineAuth({ emailAndPassword: { enabled: true } });
export const rlAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL" });
export const RateLimitAuth = rlAuth.Auth;
export const rlLocalAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL_LOCAL" });
export class LocalRateLimitAuth extends rlLocalAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_LOCAL_DEV: "1" });
  }
}
export const rlNamedAuth = emberAuth(rateLimitConfig, { project: "rl", binding: "AUTH_RL_NAMED" });
export class NamedLocalRateLimitAuth extends rlNamedAuth.Auth {
  constructor(ctx: DurableObjectState, env: Record<string, unknown>) {
    super(ctx, { ...env, EMBER_ENV: "local" });
  }
}
export const rlLazyAuth = emberAuthLazy(async () => ({ default: rateLimitConfig }), { project: "rl", binding: "AUTH_RL_LAZY" });
export const LazyRateLimitAuth = rlLazyAuth.Auth;
const customRateLimitConfig = defineAuth({
  emailAndPassword: { enabled: true },
  rateLimit: {
    customRules: {
      "/sign-in/email": { window: 10, max: 2 },
      "/sign-up/email": false,
      "/change-password": (req) => (req.headers.get("x-tight") === "1" ? { window: 10, max: 1 } : { window: 10, max: 5 }),
    },
  },
});
export const rlCustomAuth = emberAuth(customRateLimitConfig, { project: "rl", binding: "AUTH_RL_CUSTOM" });
export const CustomRateLimitAuth = rlCustomAuth.Auth;
const memoryRateLimitConfig = defineAuth({
  emailAndPassword: { enabled: true },
  rateLimit: { storage: "memory" },
});
export const rlMemoryAuth = emberAuth(memoryRateLimitConfig, { project: "rl", binding: "AUTH_RL_MEMORY" });
export const MemoryRateLimitAuth = rlMemoryAuth.Auth;

/**
 * Plain SQLite DO for the adapter conformance suite (no Better Auth instance, no boot DDL), and where the config's
 * session hook records what it saw (`record`, `entries`).
 */
export class SqlBox extends DurableObject {
  private seen: string[] = [];
  async record(entry: string): Promise<void> {
    this.seen.push(entry);
  }
  async entries(): Promise<string[]> {
    return [...this.seen];
  }
  /** test/cut runs an Auth class over this object's storage, which arms its alarm; it runs nothing. */
  override alarm(): void {}
}

export default {
  async fetch(request: Request, _env: unknown, ctx: ExecutionContext) {
    const which = request.headers.get("x-auth");
    if (which === "feed") return (await feedAuthOf(request.headers.get("x-feed-name") ?? "auth").fetch(request)) ?? new Response("not found", { status: 404 });
    if (which === "shards-refresh" || which === "shards-refresh-lazy") {
      return (await (which === "shards-refresh" ? shardsRefreshAuth : shardsRefreshLazy).fetch(request, undefined, ctx)) ?? new Response("not found", { status: 404 });
    }
    if (which === "feed-worker" || which === "feed-worker-lazy") {
      const w = feedWorkerOf(request.headers.get("x-feed-name") ?? "auth");
      return (await (which === "feed-worker" ? w.full : w.lazy).fetch(request, undefined, ctx)) ?? new Response("not found", { status: 404 });
    }
    const a =
      which === "pw" ? pwAuth
      : which === "pw-lazy" ? pwLazy
      : which === "rl" ? rlAuth
      : which === "rl-local" ? rlLocalAuth
      : which === "rl-named" ? rlNamedAuth
      : which === "rl-lazy" ? rlLazyAuth
      : which === "rl-custom" ? rlCustomAuth
      : which === "rl-memory" ? rlMemoryAuth
      : which === "shards" ? shardsAuth
      : which === "shards-lazy" ? shardsLazy
      : which === "shards-disabled" ? shardsDisabledAuth
      : which === "shards-disabled-lazy" ? shardsDisabledLazy
      : which === "shards-n1" ? shardsN1Auth
      : which === "shards-rl" ? shardsRlAuth
      : which === "rerun" ? rerunAuth
      : request.headers.get("x-lazy") === "1" ? lazyAuth
      : request.headers.get("x-auth") === "plain" ? plainAuth
      : auth;
    const handled = await a.fetch(request);
    if (handled) return handled;
    const url = new URL(request.url);
    if (url.pathname === "/__test/signing-key") {
      // A refusal as the Worker sees it across the RPC boundary (b5's caller matches on the name in the message).
      const ns = (env as unknown as Record<string, DurableObjectNamespace>)[url.searchParams.get("ns") ?? "AUTH"]!;
      const stub = ns.get(ns.idFromName(url.searchParams.get("name") ?? "auth")) as unknown as { signingKey(): Promise<unknown> };
      try {
        await stub.signingKey();
        return Response.json({ ok: true });
      } catch (e) {
        return Response.json({ ok: false, name: (e as Error).name, message: (e as Error).message, text: String(e) });
      }
    }
    if (url.pathname === "/__test/shards-lookup") {
      // A shard's refusal as the Worker sees it across the RPC boundary (#217 c1): `{ shard, instance?, q }` in the body.
      // `op`: `lookupSession` (default, `q` its query), `adminSessions` (`q` a user id) or `adminRevoke` (`q` its options).
      const { shard, instance, q, op } = (await request.json()) as { shard: number; instance?: string; q: never; op?: "lookupSession" | "adminSessions" | "adminRevoke" };
      try {
        const stub = authStub<AuthRpc>(env as unknown as Record<string, unknown>, "AUTH_SHARDS", instance ?? "auth", { shard });
        return Response.json({ ok: true, value: await stub[op ?? "lookupSession"](q) });
      } catch (e) {
        return Response.json({ ok: false, name: (e as Error).name, message: (e as Error).message });
      }
    }
    if (url.pathname === "/__test/shards-refresh-deliver") {
      // `?shard=k[&isolate=name]`, the request's own path and method in `x-deliver-path` and `x-deliver-method` (#217 c4b).
      const k = Number(url.searchParams.get("shard"));
      const method = request.headers.get("x-deliver-method") ?? "POST";
      const to = request.headers.get("x-deliver-path");
      if (!to?.startsWith("/") || !Number.isInteger(k)) return new Response("x-deliver-path (a path) and ?shard=k are required", { status: 400 });
      const forward = new Request(new URL(to, url), { method, headers: request.headers, body: method === "GET" ? null : await request.arrayBuffer() });
      forward.headers.delete("x-deliver-path");
      forward.headers.delete("x-deliver-method");
      const paths = shardsRefreshPaths(url.searchParams.get("isolate") ?? undefined);
      const res = await paths.send(forward, k, env as unknown as Record<string, unknown>, ctx, undefined, { shard: k });
      // The shard's path's counters after it, for the test to read.
      const out = new Response(res.body, res);
      out.headers.set("x-test-stats", JSON.stringify(paths.pathOf(k).stats));
      return out;
    }
    if (url.pathname === "/whoami") {
      const r = await a.verifyRequestDetailed(request, { sensitive: url.searchParams.has("sensitive") });
      return Response.json(r, { status: r ? 200 : 401 });
    }
    return new Response("not found", { status: 404 });
  },
} satisfies ExportedHandler;
