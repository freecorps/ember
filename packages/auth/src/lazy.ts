/**
 * `emberAuth` with Better Auth loaded on first use (what the generated Worker entry uses for ember/auth.config.ts).
 *
 * Every isolate of the deployment evaluates the Worker module: the `Shard`s, `System`, the Worker itself. Better
 * Auth, its plugins, Kysely and Zod are ~750 KiB of that module, needed only by the `Auth` Durable Object and by
 * `/api/auth/*` (password work in the Worker). Measured in production: `startup_time_ms` 55 with them, 7 without; a
 * shard's first call after a deploy +100 ms at the median (docs/spikes/remote/latency-protocol.md §3).
 *
 *   // generated worker entry
 *   import { emberAuthLazy } from "@freecorps/ember-auth/lazy";
 *   const auth = emberAuthLazy(() => import("../ember/auth.config.ts"), { project: "acme", static: { basePath: "/api/auth", cookieStrategy: "compact" } });
 *   export const Auth = auth.Auth;
 *   export default createEmberWorker({ ..., auth });
 *
 * With `static` (the CLI computes it from the config at build: `authStaticSettings`), `verify`, key rotation, the
 * admin calls and routing never load Better Auth: the verifier is the same one `emberAuth` builds (`settings.ts`).
 * Nor do `/api/auth/*` requests: `GET /jwks` is answered from the verifier's cached JWKS, the Turnstile gate
 * (`turnstile.ts`) and the password work (`password.ts`, scrypt, imported on the first password request) run here as
 * `emberAuth` runs them (the config's own `ember.passwordRules` come with the static settings), and everything else
 * goes straight to the DO. Exceptions, which load the config as before: a
 * config with its own password `hash`/`verify` (for password requests), and settings from an older CLI (without
 * `static.worker`, for Turnstile and password requests).
 * Without it (the function form `defineAuth((env) => ...)`), the first `verify` loads everything, as `emberAuth` does.
 *
 * The static settings are what the config resolved to in Node at build. In the value form `basePath`, `baseURL`,
 * `session.cookieCache.strategy` and `advanced.ipAddress` must not depend on the environment (read env-dependent
 * options in the function form). A difference is detected where Better Auth is loaded: the Auth DO on boot (where
 * tokens are issued and every sign-in lands), so a deployment that signs anyone in logs it. That isolate then switches
 * to the runtime values; Worker isolates keep the build-time ones until the next deploy.
 * The CLI bundles with code splitting: Better Auth, the config, the cookie-cache decoder and scrypt are chunks of
 * their own, compiled and evaluated only when first imported.
 */
import { DurableObject, env as workerEnv } from "cloudflare:workers";
import { sendCommands } from "./command-classes.ts";
import { tellMinted, type Minted } from "./minted.ts";
import type { AuthEnv } from "./define.ts";
import { checkRotateOptions, confirmEmergency, type RotatedKeys } from "./refresh/emergency.ts";
import type { OrderedJwks } from "./refresh/keys.ts";
import { isDisabledAuthPath } from "./disabled-paths.ts";
import { checksRateLimitEarly, isAuthPath, isJwksRequest, jwksFromVerifier, makeVerifier, parseJwksEnv, sameStaticSettings, secretOf, staticIssuer, type AuthStaticSettings } from "./settings.ts";
import { emptyRefreshStats, withoutInternalHeaders, type RefreshWorkerStats } from "./refresh/wire.ts";
import type { RefreshPath, ShardedRefresh, WaitUntil } from "./refresh/worker-path.ts";
import { assertPasswordRules, needsPasswordPlan, PASSWORD_RULES, type PasswordRule } from "./password-rules.ts";
import { authStub, uncountedAuthStub } from "./stub.ts";
import { AUTH_FIELDS, AUTH_HIDDEN_USER, AUTH_STOPPED, OWN_ALARM } from "./own-alarm.ts";
import { APP_SYNC, appSyncHook, replicaFamilyHook, type AppSyncShard } from "./shards/app-sync.ts";
import { SESSION_EVENTS, sessionEventsHook } from "./session-events.ts";
import type { SessionSource } from "./session-journal.ts";
import { apiShard, importPlaceKey, noRouteRedirect, notRoutable, place, queryShard, routeShard, shardOf, withoutRoutingHeaders, withRoutedShard, type AuthRouteOptions, type PlaceKey } from "./routing.ts";
import { routedFetch, type RouteHost } from "./shards/route.ts";
import { placeKeyIn, testShardsOf, withShardsOption } from "./shards/flag.ts";
import { tierStatus, tierUsers } from "./shards/admin.ts";
import { needsShardsOptIn, tierJwks, tierRotate, withStaticFingerprint } from "./shards/keys.ts";
import { turnstileGate } from "./turnstile.ts";
import type { Identity } from "./types.ts";
import type { Verifier, VerifyOptions, VerifyResult } from "./verify.ts";
import type { UserListQuery } from "./admin.ts";
import type {
  AuthKeyStatus,
  AuthApiInput,
  AuthApiResult,
  AuthDurableObject,
  AuthRpc,
  DeferredAuthClass,
  EmberAuth,
  EmberAuthSettings,
} from "./worker.ts";

export type { AuthStaticSettings };
export type { AuthKeyStatus, AuthSigningKey, RotatedJwks } from "./refresh/keys.ts";
export type { AuthDuration, RefreshSettings } from "./refresh/options.ts";
export type { AuthRefreshStaticSettings } from "./settings.ts";

export interface EmberAuthLazySettings extends EmberAuthSettings {
  /** From the CLI (`authStaticSettings(config)`); null or absent: the config is loaded to verify. */
  static?: AuthStaticSettings | null;
  /** From the CLI: the config subscribes to session events (`ember.replicate.events`, #235). */
  sessionEvents?: boolean;
}

/** The default export of ember/auth.config.ts, as `import()` gives it. */
export type AuthConfigModule = { default: unknown };

export interface EmberAuthLazy {
  /** The `Auth` Durable Object class: loads Better Auth when the object starts. */
  Auth: new (ctx: DurableObjectState, env: AuthEnv) => DurableObject<AuthEnv> & AuthRpc;
  /** See `EmberAuth.fetch` (`ctx`: background feed refreshes in `ember.refresh` mode `"worker"`; `minted`: `ember.prewarm`). */
  fetch(request: Request, env?: AuthEnv, ctx?: WaitUntil, minted?: Minted): Promise<Response | null>;
  /** See `EmberAuth.verify`: null when invalid, `AuthUnavailable` thrown when it could not be checked (#424); every `verify*` alike. */
  verify(token: string, o?: VerifyOptions): Promise<Identity | null>;
  /** See `EmberAuth.renews`; true while the config is not known (its function form, before the first load). */
  renews(): boolean;
  /** See `EmberAuth.tokenTtl`: of the config itself where the build's settings do not say (its function form, an older CLI). */
  tokenTtl(): Promise<number | null>;
  /** See `EmberAuth.shardOf`. */
  shardOf(token: string, renewal: { sid?: string }): number | undefined;
  verifySensitive(token: string): Promise<Identity | null>;
  verifyRequest(request: Request, o?: VerifyOptions): Promise<Identity | null>;
  verifyDetailed(token: string, o?: VerifyOptions): Promise<VerifyResult | null>;
  verifyRequestDetailed(request: Request, o?: VerifyOptions): Promise<VerifyResult | null>;
  /** The Auth DO's real stub, uncounted (see `EmberAuth.stub`). */
  stub(env?: AuthEnv): AuthRpc;
  api(endpoint: string, input?: AuthApiInput, env?: AuthEnv): Promise<AuthApiResult>;
  /** See `EmberAuth.rotateKeys` (`emergency`: confirmed by the Auth DO's answer, `embeddedJwksStale`). */
  rotateKeys(env?: AuthEnv, o?: { rotationId?: string; emergency?: boolean; shards?: boolean }): Promise<RotatedKeys>;
  rotateKeysOnce(env: AuthEnv, rotationId: string): Promise<RotatedKeys>;
  /** `GET /api/_ember/auth/status` (see `EmberAuth.status`); at N > 1 with `shards` and `missingShards` (§9). */
  status(env?: AuthEnv): Promise<AuthKeyStatus>;
  /** See `EmberAuth.jwks`. */
  jwks(env?: AuthEnv): Promise<OrderedJwks>;
  admin: EmberAuth["admin"];
  /** See `EmberAuth.appSync` (#217 c5c): absent at N = 1. */
  appSync?: EmberAuth["appSync"];
  /** See `EmberAuth.sessionEvents` (#235). */
  sessionEvents?: EmberAuth["sessionEvents"];
  /** See `EmberAuth.commands` (#235). */
  commands: EmberAuth["commands"];
  /**
   * This isolate's `/token` refresh counters (`EmberAuth.workerStats()`'s refresh part, shared with the loaded
   * `emberAuth`); on Auth shards (N > 1) also the timing pad's failed lookups routed by this entry point.
   */
  workerStats(): RefreshWorkerStats & { shardPadFailures?: number };
  /** The full `emberAuth` (loads Better Auth and the config). */
  load(): Promise<EmberAuth>;
  /** Whether `load()` has run in this isolate (tests, diagnostics). */
  loaded(): boolean;
}

export function emberAuthLazy(
  config: () => Promise<AuthConfigModule>,
  settings: EmberAuthLazySettings,
  /** The full implementation (tests inject a counting loader). */
  impl: () => Promise<Pick<typeof import("./worker.ts"), "emberAuth">> = () => import("./worker.ts"),
): EmberAuthLazy {
  const { static: known, sessionEvents, ...rest } = settings;
  if (settings.passwordRules) assertPasswordRules(settings.passwordRules, "emberAuthLazy: passwordRules");
  /** Built-in rules, then the config's (`ember.passwordRules`, carried in the static settings), then the settings'. */
  const rulesOf = (s: AuthStaticSettings): Record<string, PasswordRule> => {
    const fromConfig = s.worker?.passwordRules;
    return fromConfig || settings.passwordRules ? { ...PASSWORD_RULES, ...(fromConfig ?? {}), ...(settings.passwordRules ?? {}) } : PASSWORD_RULES;
  };
  let rulesFor: { s: AuthStaticSettings; rules: Record<string, PasswordRule> } | null = null;
  const getEnv = (): AuthEnv => settings.env ?? (workerEnv as unknown as AuthEnv);
  const bindingName = settings.binding ?? "AUTH";
  const instance = settings.instance ?? "auth";
  // Auth shards (#217 c1, c6d): `ember.shards` > 1 as the build embedded it (or the internal `testShards` flag's N > 1),
  // routed as `emberAuth` routes them. The flag's refresh knobs apply at every N (tests only; none in production).
  const { layout, refreshKnobs } = withShardsOption(testShardsOf(settings), known);
  const stubOf = (env: AuthEnv, shard = 0): AuthRpc =>
    authStub<AuthRpc>(
      env,
      bindingName,
      instance,
      layout ? { shard, ...(layout.locationHint ? { locationHint: layout.locationHint } : {}), ...(layout.observeRpc ? { observe: (m: string) => layout.observeRpc!(shard, m) } : {}) } : undefined,
    );
  const rawStubOf = (env: AuthEnv): AuthRpc => uncountedAuthStub<AuthRpc>(env, bindingName, instance);
  const apiKeyHeader = settings.apiKeys ? ((typeof settings.apiKeys === "object" ? settings.apiKeys.header : undefined) ?? "x-api-key").toLowerCase() : null;
  // Routed as `emberAuth` routes them (`worker.ts`): per-user admin by the user id's tag, `api()` by `apiShard`, and
  // what needs every shard on each of them (`shards/admin.ts`, `shards/keys.ts`).
  const ownerShard = (id: unknown): number => (layout ? shardOf(id, layout.n) : 0);
  const apiShardOf = (input: AuthApiInput): number => (layout ? apiShard(input, { n: layout.n, project: settings.project, apiKeyHeader }) : 0);
  /** The Worker's routing at N > 1, the one `emberAuth` uses (`shards/route.ts`, review A-1 on #374). */
  let placeKey: Promise<PlaceKey> | null = null;
  const routeHost: RouteHost | null = layout
    ? {
        n: layout.n,
        project: settings.project,
        apiKeyHeader,
        // Imported once per isolate; a failure is not cached (gotcha 2).
        placeKey: () =>
          (placeKey ??= Promise.resolve()
            .then(() => importPlaceKey(placeKeyIn(layout, getEnv())))
            .catch((e: unknown) => {
              placeKey = null;
              throw e;
            })),
        secret: (env) => secretOf(settings, env as AuthEnv),
        stub: (env, k) => stubOf(env as AuthEnv, k),
        stats: { padFailures: 0 },
      }
    : null;
  /** The shard of a `<basePath>/*` request (§3), passed via `AuthHandleOptions` (and transitional headers for one release) for the shard's self-check; 0 without shards. */
  const routed = (request: Request, route: string): { request: Request; shard: number; opts?: AuthRouteOptions } => {
    if (!layout) return { request, shard: 0 };
    const shard = routeShard({ route, headers: request.headers, project: settings.project, n: layout.n, apiKeyHeader });
    // Transitional (#250): keep `withRoutedShard` headers beside `opts` for one release so a new Worker works against
    // an older Auth DO during `ember deploy --gradual`; remove once every DO reads `AuthHandleOptions`.
    return { request: withRoutedShard(request, shard), shard, opts: { shard } };
  };

  /** The static settings in use: null after a divergence (this isolate then verifies and routes as `emberAuth`). */
  let active: AuthStaticSettings | null = known ?? null;
  let verifier: Verifier | null = null;
  let full: Promise<EmberAuth> | null = null;
  let isLoaded = false;
  let loaded: EmberAuth | null = null;
  let gate: ReturnType<typeof turnstileGate> | null = null;
  const load = (): Promise<EmberAuth> =>
    (full ??= Promise.all([impl(), config()]).then(([m, c]) => {
      const auth = m.emberAuth(c.default as Parameters<typeof m.emberAuth>[0], rest);
      // §2.1 (#217 c6d): the Worker routed with the build's N; a config that resolves to another N or hint serves nothing.
      const [got, want] = [auth.staticSettings, known ?? null];
      if ((got.shards ?? 1) !== (want?.shards ?? 1) || (got.locationHint ?? null) !== (want?.locationHint ?? null)) {
        throw new Error(`auth: ember.shards resolved to ${got.shards ?? 1}${got.locationHint ? ` (${got.locationHint})` : ""} at runtime, but the build embedded ${want?.shards ?? 1}${want?.locationHint ? ` (${want.locationHint})` : ""}: set ember.shards in defineAuth({ ... })'s object form, not from the env, and redeploy`);
      }
      isLoaded = true;
      loaded = auth;
      // The CLI read the same file at build: a difference means the config reads something at runtime that the
      // build did not see. The full path is the reference; say so loudly.
      if (known) {
        const s = auth.staticSettings;
        if (known.appClaims === undefined) {
          console.warn(
            "ember: the build's auth settings do not say whether the app has ember.claims (an ember CLI older than #651 built them): every request with cookies asks the Auth object for its session, " +
              "as for an app that has them. Rebuild and redeploy with the current CLI",
          );
        }
        if (!sameStaticSettings(s, known)) {
          active = null;
          verifier = null;
          // A build from a CLI older than #358 carries no `disabledPaths`: the only difference, not an env read.
          const { disabledPaths: _d, ...withoutPaths } = s;
          console.error(
            known.disabledPaths === undefined && s.disabledPaths !== undefined && sameStaticSettings(withoutPaths, known)
              ? `ember: the build's auth settings carry no disabledPaths (an ember CLI older than #358 built them), but the config lists ${JSON.stringify(s.disabledPaths)}: ` +
                  "this isolate now uses the runtime values, but isolates that only verify tokens keep the build-time ones. " +
                  "Rebuild and redeploy with the current CLI"
              : `ember: auth.config.ts resolved differently at runtime than at build (${JSON.stringify(s)} vs ${JSON.stringify(known)}): ` +
                  "this isolate now uses the runtime values, but isolates that only verify tokens keep the build-time ones. " +
                  "Read env-dependent auth options in defineAuth((env) => ...) and redeploy",
          );
        }
      }
      return auth;
    }));
  // A failed load is retried on the next call (a transient error must not poison the isolate).
  const loadOnce = () => load().catch((e) => {
    full = null;
    throw e;
  });

  /**
   * `ember.refresh` mode `"worker"`: the path `emberAuth` uses, the same instance once it loads (`sharedRefreshPath`),
   * imported only when the static settings turn the mode on, so an app without it loads none of it.
   */
  let refresh: { s: AuthStaticSettings; path: Promise<RefreshPath> } | null = null;
  let refreshStats: RefreshWorkerStats | null = null;
  const pathOf = (s: AuthStaticSettings): Promise<RefreshPath> => {
    if (refresh?.s === s) return refresh.path;
    const r = s.refresh!;
    const path = import("./refresh/worker-path.ts").then((m) => {
      const p = m.sharedRefreshPath(
        { binding: bindingName, instance },
        { project: settings.project, basePath: s.basePath, settings: r, issuer: (env) => staticIssuer({ baseURL: settings.baseURL, env, config: s }), secret: (env) => secretOf(settings, env), stub: (env) => stubOf(env), ...refreshKnobs },
      );
      refreshStats = p.stats;
      return p;
    });
    const entry = { s, path };
    refresh = entry;
    // A failed import (or a throw in `sharedRefreshPath`) is not cached: that request fails, the next one tries again
    // (every request past the gate goes through here in this mode, so a cached rejection would fail them all).
    path.catch(() => {
      if (refresh === entry) refresh = null;
    });
    return path;
  };
  /** At N > 1 (#217 c4b): one path per Auth shard, the same instances `emberAuth` builds once it loads. */
  let sharded: { s: AuthStaticSettings; p: Promise<ShardedRefresh> } | null = null;
  let shardedLive: ShardedRefresh | null = null;
  const shardedOf = (s: AuthStaticSettings, n: number): Promise<ShardedRefresh> => {
    if (sharded?.s === s) return sharded.p;
    const r = s.refresh!;
    const p = import("./refresh/worker-path.ts").then((m) =>
      (shardedLive = m.shardedRefresh({ binding: bindingName, instance }, n, {
        project: settings.project,
        basePath: s.basePath,
        settings: r,
        issuer: (env) => staticIssuer({ baseURL: settings.baseURL, env, config: s }),
        secret: (env) => secretOf(settings, env),
        stub: (env, k) => stubOf(env, k),
        ...refreshKnobs,
      })),
    );
    const entry = { s, p };
    sharded = entry;
    // Not cached when it fails (gotcha 2): the next request imports again.
    p.catch(() => {
      if (sharded === entry) sharded = null;
    });
    return p;
  };
  /** `routedFetch`'s delivery in `worker` mode at N > 1: the shard's refresh path; undefined otherwise. */
  const deliverOf = (env: AuthEnv, ctx: WaitUntil | undefined) => {
    const s = active;
    if (!layout || !s?.refresh) return undefined;
    return async (req: Request, k: number, plan: Parameters<AuthRpc["handle"]>[1], routing: AuthRouteOptions) => (await shardedOf(s, layout.n)).send(req, k, env, ctx, plan, routing);
  };
  /** The DO path for a request past the gate and the password plan: the refresh path in `worker` mode. */
  const send = async (
    request: Request,
    env: AuthEnv,
    ctx: WaitUntil | undefined,
    plan?: Parameters<AuthRpc["handle"]>[1],
    shard = 0,
    opts?: AuthRouteOptions,
  ): Promise<Response> => {
    const s = active;
    if (s?.refresh) {
      // Unreachable today (`routeHost` intercepts N > 1 before `send` runs); kept as defense in depth so `opts` is never dropped.
      if (layout) return (await shardedOf(s, layout.n)).send(request, shard, env, ctx, plan, opts);
      return (await pathOf(s)).send(request, env, ctx, plan, undefined, opts);
    }
    return noRouteRedirect(withoutInternalHeaders(await stubOf(env, shard).handle(request, plan, opts)));
  };

  const getVerifier = async (): Promise<Verifier> => {
    if (!active) return (await loadOnce()).verifier();
    return (verifier ??= makeVerifier({
      project: settings.project,
      settings,
      config: active,
      env: getEnv(),
      stub: (q) => stubOf(getEnv(), layout && q ? queryShard(q, { n: layout.n, project: settings.project, apiKeyHeader }) : 0),
      ...(layout ? { shards: { n: layout.n, stub: (k: number) => stubOf(getEnv(), k) } } : {}),
    }));
  };

  class Auth extends DurableObject<AuthEnv> implements AuthRpc {
    #inner: (AuthDurableObject & { boot(): Promise<void> }) | null = null;

    constructor(ctx: DurableObjectState, env: AuthEnv) {
      super(ctx, env);
      // No event reaches the object before Better Auth is loaded and the boot (migration) has run.
      void ctx.blockConcurrencyWhile(async () => {
        const auth = await loadOnce();
        const inner = new (auth.Auth as unknown as DeferredAuthClass)(ctx, env, { deferBoot: true });
        await inner.boot();
        this.#inner = inner;
      });
    }

    private get inner(): AuthDurableObject {
      if (!this.#inner) throw new Error("auth: the Auth object did not start");
      return this.#inner;
    }
    /** Better Auth options the object runs with (tests). */
    get options() {
      return this.inner.options;
    }
    override fetch(request: Request): Promise<Response> {
      // What the full class's `fetch` does.
      return this.inner.handle(request);
    }
    // Every RPC forwards all its arguments (`...args`): an option added to the full class reaches it through this one
    // too, never dropped (docs/design/auth-refresh.md §2.2, §4.3).
    handle(...args: Parameters<AuthRpc["handle"]>) {
      return this.inner.handle(...args);
    }
    credentialHash(...args: Parameters<AuthRpc["credentialHash"]>) {
      return this.inner.credentialHash(...args);
    }
    rateLimitCheck(...args: Parameters<AuthRpc["rateLimitCheck"]>) {
      return this.inner.rateLimitCheck(...args);
    }
    ownsVerification(...args: Parameters<AuthRpc["ownsVerification"]>) {
      return this.inner.ownsVerification(...args);
    }
    consume(...args: Parameters<AuthRpc["consume"]>) {
      return this.inner.consume(...args);
    }
    lookupSession(...args: Parameters<AuthRpc["lookupSession"]>) {
      return this.inner.lookupSession(...args);
    }
    getJwks(...args: Parameters<AuthRpc["getJwks"]>) {
      return this.inner.getJwks(...args);
    }
    stats(...args: Parameters<AuthRpc["stats"]>) {
      return this.inner.stats(...args);
    }
    userForSync(...args: Parameters<AuthRpc["userForSync"]>) {
      return this.inner.userForSync(...args);
    }
    rotateJwks(...args: Parameters<AuthRpc["rotateJwks"]>) {
      return this.inner.rotateJwks(...args);
    }
    rotateJwksOnce(...args: Parameters<AuthRpc["rotateJwksOnce"]>) {
      return this.inner.rotateJwksOnce(...args);
    }
    signingKey(...args: Parameters<AuthRpc["signingKey"]>) {
      return this.inner.signingKey(...args);
    }
    invalidations(...args: Parameters<AuthRpc["invalidations"]>) {
      return this.inner.invalidations(...args);
    }
    authStatus(...args: Parameters<AuthRpc["authStatus"]>) {
      return this.inner.authStatus(...args);
    }
    api(...args: Parameters<AuthRpc["api"]>) {
      return this.inner.api(...args);
    }
    importUsers(...args: Parameters<AuthRpc["importUsers"]>) {
      return this.inner.importUsers(...args);
    }
    importAuthTables(...args: Parameters<AuthRpc["importAuthTables"]>) {
      return this.inner.importAuthTables(...args);
    }
    adminUsers(...args: Parameters<AuthRpc["adminUsers"]>) {
      return this.inner.adminUsers(...args);
    }
    adminUsersPage(...args: Parameters<AuthRpc["adminUsersPage"]>) {
      return this.inner.adminUsersPage(...args);
    }
    adminSessions(...args: Parameters<AuthRpc["adminSessions"]>) {
      return this.inner.adminSessions(...args);
    }
    adminRevoke(...args: Parameters<AuthRpc["adminRevoke"]>) {
      return this.inner.adminRevoke(...args);
    }
    applyCommands(...args: Parameters<AuthRpc["applyCommands"]>) {
      return this.inner.applyCommands(...args);
    }
    applyTenantCommands(...args: Parameters<AuthRpc["applyTenantCommands"]>) {
      return this.applyCommands(...args);
    }
    readRows(...args: Parameters<AuthRpc["readRows"]>) {
      return this.inner.readRows(...args);
    }
    async reserve(...args: Parameters<AuthRpc["reserve"]>) {
      return this.inner.reserve(...args);
    }
    async queryKey(...args: Parameters<AuthRpc["queryKey"]>) {
      return this.inner.queryKey(...args);
    }
    async deliver(...args: Parameters<AuthRpc["deliver"]>) {
      return this.inner.deliver(...args);
    }
    async refAdd(...args: Parameters<AuthRpc["refAdd"]>) {
      return this.inner.refAdd(...args);
    }
    async repState() {
      return this.inner.repState();
    }
    async remote(...args: Parameters<AuthRpc["remote"]>) {
      return this.inner.remote(...args);
    }
    /** The full class's (the directory's, #217 c2: nothing at N = 1), with the running alarm the outbox wrap passes. */
    [OWN_ALARM](): boolean {
      return this.inner[OWN_ALARM]?.() === true;
    }
    /** The full class's refusal (#217 c6d), for the outbox wrap; null before the full class is built. */
    [AUTH_STOPPED](): string | null {
      return (this.#inner as { [AUTH_STOPPED]?(): string | null } | null)?.[AUTH_STOPPED]?.() ?? null;
    }
    /** The full class's (#507), for the outbox wrap; null before the full class is built: its boot lets no call in. */
    [AUTH_FIELDS](): Promise<void> | null {
      return (this.#inner as { [AUTH_FIELDS]?(): Promise<void> | null } | null)?.[AUTH_FIELDS]?.() ?? null;
    }
    [AUTH_HIDDEN_USER](): ReadonlySet<string> | undefined {
      return (this.#inner as { [AUTH_HIDDEN_USER]?(): ReadonlySet<string> } | null)?.[AUTH_HIDDEN_USER]?.();
    }
    /**
     * The full class's consistent read (#217 c5c), for the outbox wrap's profile sync at N > 1; undefined at N = 1, and
     * before the full class exists (re-check C C-2: the outbox's layout lookup answers N = 1 then, never throws; at N > 1
     * nothing asks before the boot, since every hook carries its shard and the alarm waits for the boot).
     */
    [APP_SYNC](): AppSyncShard | undefined {
      return (this.#inner as { [APP_SYNC]?(): AppSyncShard | undefined } | null)?.[APP_SYNC]?.();
    }
    /** The full class's subscription to session events (#235), for the outbox wrap; undefined before the full class exists. */
    [SESSION_EVENTS](): SessionSource | undefined {
      return (this.#inner as { [SESSION_EVENTS]?(): SessionSource | undefined } | null)?.[SESSION_EVENTS]?.();
    }
    override async alarm(info?: AlarmInvocationInfo, running?: number | null) {
      return (this.inner.alarm as ((info?: AlarmInvocationInfo, running?: number | null) => Promise<void>) | undefined)?.call(this.inner, info, running);
    }
  }
  Object.defineProperty(Auth, "name", { value: "Auth" });

  async function serve(request: Request, env: AuthEnv, ctx: WaitUntil | undefined): Promise<Response | null> {
    // Only `<basePath>/*` (and the oauth-provider's issuer metadata) needs Better Auth; every other path answers null.
    if (!active || isLoaded) return (await loadOnce()).fetch(request, env, ctx);
    const path = new URL(request.url).pathname;
    if (!isAuthPath(path, active)) return null;
    // Never a client's routing headers, on any path (§2.1, review A-1).
    request = withoutRoutingHeaders(request);
    // #358: as the full `fetch` does, a path Better Auth's `disabledPaths` lists goes straight to the DO (its 404),
    // never through the refresh path (which serves `/token` only, and is not built when `/token` is listed).
    const route = path.startsWith(active.basePath) ? path.slice(active.basePath.length) || "/" : path;
    if (isDisabledAuthPath(path, active)) {
      const r = routed(request, route);
      return noRouteRedirect(withoutInternalHeaders(await stubOf(env, r.shard).handle(r.request, undefined, r.opts)));
    }
    // What the full `fetch` does, in the same order, without evaluating Better Auth in this isolate: the JWKS from
    // the verifier's cache, the Turnstile gate, the password plan, then the DO.
    const jwks = await jwksFromVerifier(request, route, getVerifier);
    if (jwks) return jwks;
    // A load during that await may have found a divergence (`active` is then null): the full path from here on.
    if (!active) return (await loadOnce()).fetch(request, env, ctx);
    if (rulesFor?.s !== active) rulesFor = { s: active, rules: rulesOf(active) };
    const rules = rulesFor.rules;
    const passwordWork = needsPasswordPlan(request.method, route, rules);
    if (routeHost && !settings.turnstile && !passwordWork) return routedFetch(routeHost, request, route, env, null, deliverOf(env, ctx));
    if (!settings.turnstile && !passwordWork) {
      const r = routed(request, route);
      return send(r.request, env, ctx, undefined, r.shard, r.opts);
    }
    // Settings from an older CLI: the Worker's own work needs the config.
    const light = active.worker;
    if (!light) return (await loadOnce()).fetch(request, env, ctx);
    if (settings.turnstile && !isJwksRequest(request, route)) {
      gate ??= turnstileGate(settings.turnstile, { basePath: active.basePath, ...(light.ipAddress ? { advanced: { ipAddress: light.ipAddress } } : {}) });
      const rejected = await gate(request, env);
      if (rejected) return rejected;
    }
    if (routeHost && !passwordWork) return routedFetch(routeHost, request, route, env, null, deliverOf(env, ctx));
    if (!passwordWork) {
      const r = routed(request, route);
      return send(r.request, env, ctx, undefined, r.shard, r.opts);
    }
    // The config's own password hooks: hashed with them (the token, if any, is spent: no second gate).
    if (light.hasher !== "default") return (await loadOnce()).fetchGated(request, env, ctx);
    const { defaultHasher, precheckForStub, preparePasswordPlan } = await import("./password.ts");
    // A load during the gate (or that import) may have found a divergence (`active` is then null): the runtime
    // config's hasher, past the gate already (no second gate, the token is spent).
    if (!active) return (await loadOnce()).fetchGated(request, env, ctx);
    // As the full `fetch` does (#454): no question to a limiter that is off.
    const checkEarly = checksRateLimitEarly(light.rateLimit, env);
    if (routeHost) {
      return routedFetch(routeHost, request, route, env, (req, lookup, precheck) => preparePasswordPlan(req, route, defaultHasher, lookup, rules, precheck), deliverOf(env, ctx), { early: checkEarly });
    }
    const r = routed(request, route);
    const stub = stubOf(env, r.shard);
    const { request: forward, plan, response } = await preparePasswordPlan(r.request, route, defaultHasher, (by) => stub.credentialHash(by) as Promise<string | null>, rules, checkEarly ? precheckForStub(stub) : undefined);
    if (response) return withoutInternalHeaders(response);
    // Same during the planning (body, hashing, credential lookup): a default-hasher plan does not fit the runtime
    // hooks. `forward` still carries the body; past the gate already (and past the limiter if already checked).
    if (!active) return (await loadOnce()).fetchGated(forward, env, ctx, plan?.rateLimitChecked);
    return send(forward, env, ctx, plan, r.shard, r.opts);
  }

  return {
    Auth,
    async fetch(request, env = getEnv(), ctx, minted) {
      const response = await serve(request, env, ctx);
      // The config's own settings once this isolate loaded it: the build's may not have the option, or another value.
      const s = loaded?.staticSettings ?? active;
      if (s) tellMinted(request, response, s.basePath, s.prewarm, ctx, minted);
      return response;
    },
    verify: async (token, o) => (await getVerifier()).verify(token, o),
    // As the verifier in use (`getVerifier`): the build's settings while they hold, then the config's.
    renews: () => (active ? active.appClaims !== false : loaded ? loaded.renews() : true),
    tokenTtl: async () => (active?.tokenTtl !== undefined ? active.tokenTtl : (await loadOnce()).tokenTtl()),
    // (As `verify` asks at a renewal, verify-core.ts.)
    shardOf: (token, { sid }) => (layout ? queryShard(sid ? { sessionId: sid } : { token }, { n: layout.n, project: settings.project, apiKeyHeader }) : undefined),
    verifySensitive: async (token) => (await getVerifier()).verify(token, { sensitive: true }),
    verifyRequest: async (request, o) => (await getVerifier()).verifyRequest(request, o),
    verifyDetailed: async (token, o) => (await getVerifier()).verifyDetailed(token, o),
    verifyRequestDetailed: async (request, o) => (await getVerifier()).verifyRequestDetailed(request, o),
    stub: (env = getEnv()) => rawStubOf(env),
    async api(endpoint, input, env = getEnv()) {
      return stubOf(env, apiShardOf(input ?? {})).api(endpoint, input);
    },
    async rotateKeysOnce(env, rotationId) {
      if (!active) return (await loadOnce()).rotateKeysOnce(env, rotationId);
      if (layout) return tierRotate(layout, (k) => stubOf(env, k).rotateJwksOnce(rotationId), { emergency: false, shardOfKid: ownerShard }).finally(() => (verifier = null));
      const jwks = await stubOf(env).rotateJwksOnce(rotationId);
      verifier = null;
      return jwks as unknown as RotatedKeys;
    },
    async rotateKeys(env = getEnv(), o = {}) {
      checkRotateOptions(o);
      // Without static settings the full verifier is the one in use: let it drop its cached keys itself.
      if (!active) return (await loadOnce()).rotateKeys(env, o);
      // N Auth shards (§7.3): every shard rotates, or the call fails naming the ones that did not.
      if (layout) {
        if (o.emergency === true && o.shards !== true) throw needsShardsOptIn();
        const id = o.rotationId === undefined ? {} : { rotationId: o.rotationId };
        const staticJwks = () => settings.jwks ?? parseJwksEnv(env.EMBER_AUTH_JWKS);
        return tierRotate(layout, (k) => stubOf(env, k).rotateJwks(o.emergency === true ? { emergency: true } : id), { emergency: o.emergency === true, shardOfKid: ownerShard, staticJwks }).finally(() => (verifier = null));
      }
      // §4.3: the emergency reaches the Auth DO, and its answer must confirm it (never a plain rotation read as one).
      if (o.emergency === true) {
        const r = await stubOf(env).rotateJwks({ emergency: true });
        verifier = null;
        return confirmEmergency(r);
      }
      const jwks = await stubOf(env).rotateJwks(o.rotationId === undefined ? {} : { rotationId: o.rotationId });
      verifier = null;
      return jwks as unknown as RotatedKeys;
    },
    status: async (env = getEnv()) => (layout ? withStaticFingerprint(tierStatus(layout, (k) => stubOf(env, k).authStatus()), settings.jwks, () => parseJwksEnv(env.EMBER_AUTH_JWKS)) : stubOf(env).authStatus()),
    jwks: async (env = getEnv()) => (layout ? tierJwks(layout, (k) => stubOf(env, k).getJwks(), ownerShard) : stubOf(env).getJwks()),
    ...(layout ? { appSync: { ...appSyncHook(layout.n, stubOf, ownerShard), replicas: replicaFamilyHook(layout.n, stubOf, ownerShard, layout.deadline && (() => layout.deadline!("replicas"))) } } : {}),
    ...(sessionEvents ? { sessionEvents: sessionEventsHook(layout?.n ?? 1, stubOf, ownerShard) } : {}),
    admin: {
      users: ((env: AuthEnv, q?: UserListQuery) => (layout ? tierUsers(layout, q ?? {}, (k, o) => stubOf(env, k).adminUsersPage(o)) : stubOf(env).adminUsers(q))) as EmberAuth["admin"]["users"],
      sessions: (env, userId) => stubOf(env, ownerShard(userId)).adminSessions(userId),
      async revoke(env, o) {
        if (o.sessionId !== undefined && ownerShard(o.sessionId) !== ownerShard(o.userId)) throw notRoutable("adminRevoke: the session is not on its user's Auth shard");
        return stubOf(env, ownerShard(o.userId)).adminRevoke(o);
      },
    },
    commands: {
      ...(routeHost ? { shards: routeHost.n, resolve: async (_env: AuthEnv, kind: string, key: string) => (await place(await routeHost.placeKey(), `${kind}:${key}`)) % routeHost.n } : {}),
      apply: (env, target, source, batch) => sendCommands(stubOf(env, target), source, batch),
      read: (env, target, source, query) => stubOf(env, target).readRows(source, query),
    },
    workerStats: (): RefreshWorkerStats & { shardPadFailures?: number } => {
      const full = loaded?.workerStats();
      // The pad's failures of both routers: this one's, and the loaded `emberAuth`'s when it served a request.
      const pad = routeHost?.stats ? { shardPadFailures: routeHost.stats.padFailures + (full?.shardPadFailures ?? 0) } : {};
      if (refreshStats) return { ...structuredClone(refreshStats), ...pad };
      if (shardedLive) return { ...shardedLive.stats(), ...pad };
      // The loaded `emberAuth` served every request (no static settings, or a divergence): its path, the same instance.
      const { workerHashes: _h, workerVerifies: _v, shardPadFailures: _p, ...r } = full ?? { workerHashes: 0, workerVerifies: 0, ...emptyRefreshStats() };
      return { ...r, ...pad };
    },
    load: loadOnce,
    loaded: () => isLoaded,
  };
}
