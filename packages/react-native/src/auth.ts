/**
 * Better Auth from React Native without cookies (the pattern of Better Auth's Expo client plugin, minus the
 * dependency): Ember's Auth DO always runs the `bearer()` and `jwt()` plugins (PLAN §9), so
 *
 * 1. sign-in/sign-up answers with the session token in `set-auth-token`; it is kept in SecureStore;
 * 2. every auth call sends it as `Authorization: Bearer <session token>`;
 * 3. `fetchToken()` mints a short JWT at `GET /api/auth/token` (cached until shortly before `exp`), which is what
 *    `EmberClient` sends on the socket (`auth` option) and on HTTP calls.
 *
 * A 401 from `/token` or a `null` session means the session was revoked or expired: the stored token is dropped
 * and the state becomes `signedOut`.
 *
 * Concurrent calls share requests: `getSession()` calls in flight for the same session are one `/get-session`, and a
 * `fetchToken()` while one is in flight waits for it — Better Auth's jwt plugin answers `get-session` with a fresh JWT
 * in `set-auth-jwt`, so the app start (validate the stored session, then the socket asks for a token) is one request
 * instead of two. Without that header, `/token` is called as before.
 *
 * Grants (auth-refresh.md §2.4, §5.1): a server running Worker refresh answers `/token` and `/get-session` with a
 * grant in `set-auth-grant`; it is kept (`grantStore`, in memory by default; `asyncGrantStore()` keeps it across
 * launches) and sent back on `/token` and `/get-session` as `x-ember-grant`, so the Worker answers both without the
 * Auth DO (get-session-worker.md G9). An empty `set-auth-grant` (on any answer: the caller's own
 * write) drops the grant and the cached JWT, and a `/token` answer sent before it is discarded. `fetchToken({ fresh:
 * true })` (what `EmberClient` asks after a `revoked` refusal) skips the cache and sends `x-ember-grant: none`, once
 * a grant was received. Against a server that sends no grant none of this runs.
 *
 * Re-issue (#328, auth-sharding.md §15 row 23): an answer whose `set-auth-token` differs from the token its request was
 * sent with, while that token is still the signed-in one, re-issues the session (`change-password` with
 * `revokeOtherSessions` deletes every session of the user and answers a new one). The new token replaces the old one
 * with the answer's own `set-auth-jwt` (or none: the cached JWT names the old session), the held grant is dropped (it is
 * bound to the old token), and no identity listener fires: the user is the same, so sockets and queries are left
 * alone. Only a 2xx that names the signed-in user (its `user.id`, its JWT's `sub`) re-issues: a switch to another
 * user's session is not one. Any other `set-auth-token` changes nothing: the same value (the bearer plugin sends it on
 * every session slide), or an answer for a session signed out or switched away while it was in flight. Answers that
 * start a session (sign-in, sign-up, impersonation) are never re-issues.
 */
import { rateLimited, type EmberClient } from "@freecorps/ember-client";
import { base64ToBytes, redirected } from "@freecorps/ember-values";
import { tokenEnd } from "@freecorps/ember-values/token-end";
import { loadAsyncStorage, type AsyncStorageLike } from "./modules.ts";
import { defaultTokenStore, type TokenStore } from "./storage.ts";

export interface AuthUser {
  id: string;
  email: string;
  name?: string;
  emailVerified?: boolean;
  image?: string | null;
  [field: string]: unknown;
}

export type AuthState =
  /** `error`: the store with the session could not be read. It is read again; signing in or out ends it too. */
  | { status: "loading"; user: null; error?: Error }
  | { status: "signedOut"; user: null }
  /** `user` is null until the first `getSession()` after a restart answers. */
  | { status: "signedIn"; user: AuthUser | null };

export interface EmberAuthClientOptions {
  /** Deployment URL (the Worker that serves `/api/auth/*`). */
  url: string;
  /** Default `/api/auth` (also for an empty string, as Better Auth and the server resolve it). */
  basePath?: string;
  /** Default: SecureStore on iOS/Android, localStorage on web. */
  tokenStore?: TokenStore;
  /** Default `globalThis.fetch`. One of your own has to pass `init.redirect` on (no redirect is followed). */
  fetch?: typeof fetch;
  /**
   * `Origin` header for state-changing calls. Better Auth rejects untrusted origins; native apps have none, so the
   * default sends the deployment's own origin (always trusted). `null` omits it (browsers set their own).
   */
  origin?: string | null;
  /** Mint a new JWT this long before the cached one expires. Default 30 s. */
  jwtRefreshMarginMs?: number;
  /** Validate the stored session (`get-session`) right after loading it. Default true. */
  validateOnLoad?: boolean;
  now?: () => number;
  /**
   * Where the grant `set-auth-grant` brings is kept. Default: memory (the launch's `/get-session` brings one). A grant
   * is not a credential, so it needs no SecureStore. `asyncGrantStore()` keeps it across launches, so a cold launch's
   * `/get-session` is served by the Worker too (read its privacy note). `false`: never keep or send one.
   */
  grantStore?: GrantStore | false;
  /**
   * When `x-ember-grant` is sent: `"same-origin"` (default) on native and when the page's origin is the deployment's
   * (Expo web), `"always"` (a cross-origin app whose CORS allows `x-ember-grant` and exposes `set-auth-grant`), or
   * `"never"`. On the web a request with the header that fails is sent once more without it. If that is answered, and none
   * with a grant ever was, the header is taken for refused (CORS, a proxy) and stops until the page is loaded again.
   */
  grantHeader?: "same-origin" | "always" | "never";
}

/** Where `EmberAuthClient` keeps its grant (auth-refresh.md §2.4). */
export interface GrantStore {
  get(): Promise<string | null>;
  set(grant: string): Promise<void>;
  clear(): Promise<void>;
}

/**
 * A `GrantStore` in AsyncStorage (`@react-native-async-storage/async-storage`, or any store with its three methods), so
 * the grant survives an app restart and a cold launch's `/get-session` and `/token` are answered by the Worker, not the
 * Auth DO (docs/design/get-session-worker.md G9). Opt-in, for this privacy cost:
 *
 * - A grant is not a credential: without the session token (in SecureStore) the Worker refuses it, and its session
 *   body `b` is encrypted under a key only the server holds.
 * - It does hold, readable, the JWT claims (`p`: email, name, and whatever `ember.claims` returns, such as roles or
 *   tenant ids), the session and user ids, and the session's timing. Nothing of that is at rest with the default
 *   memory store.
 * - AsyncStorage is not encrypted, and it is in device backups by default: Android Auto Backup (exclude the
 *   `RKStorage` database, or the store's file, in `android:fullBackupContent` / `dataExtractionRules`) and iOS backups.
 *
 * Why not SecureStore: Expo documents that values over 2,048 bytes may be refused, and a grant with its body is
 * 1.3-3.8 KB.
 */
export function asyncGrantStore(asyncStorage?: AsyncStorageLike | null, key = "ember.grant"): GrantStore {
  const store = asyncStorage === undefined ? loadAsyncStorage() : asyncStorage;
  if (!store) throw new Error("asyncGrantStore: install @react-native-async-storage/async-storage or pass a store");
  return {
    get: async () => (await store.getItem(key)) ?? null,
    set: (grant) => store.setItem(key, grant),
    clear: () => store.removeItem(key),
  };
}

/** The default `GrantStore`: the grant lives as long as the process. */
export function memoryGrantStore(): GrantStore {
  let g: string | null = null;
  return {
    get: async () => g,
    set: async (grant) => void (g = grant),
    clear: async () => void (g = null),
  };
}

/**
 * Answers that start another session rather than re-issue this one (sign-in, sign-up: `establish()`; the admin plugin's
 * impersonation, RB3-10): their `set-auth-token` is never adopted by `request()`.
 */
const NEW_SESSION_PATH = /^\/(?:sign-in|sign-up)(?:\/|$)|^\/admin\/(?:impersonate-user|stop-impersonating)$/;

/** How many `/token` answers a run of resets may discard before `fetchToken` takes the last one as is. */
const MAX_RESET_REMINTS = 3;

/**
 * How long after a write of this client the Worker's cache may still hold, and use, a grant from before it: the longest
 * `feedMaxAge` (60 s) and the 1 s between clocks (docs/design/auth-refresh.md §5.1), and some to spare.
 */
const LATE_GRANT_MS = 65_000;
/** Not the device's clock, which may be set meanwhile. */
const upFor = () => (typeof globalThis.performance?.now === "function" ? performance.now() : Date.now());

export class AuthError extends Error {
  /** A 429, whatever its `code`: what `isRateLimited` goes by. */
  readonly rateLimited: boolean;
  constructor(
    /** Of Better Auth's answer; 0 for `REDIRECTED`, which is none. */
    readonly status: number,
    readonly code: string,
    message: string,
    /** Of a 429: how long to wait, when the answer said it. */
    readonly data?: { readonly retryAfterMs?: number } | undefined,
  ) {
    super(message);
    this.name = "AuthError";
    this.rateLimited = status === 429;
  }
}

/** Better Auth itself says that the session is over: never what another address answered (a hotel's sign-in page). */
const isRevoked = (e: unknown): boolean => e instanceof AuthError && e.status === 401 && e.code !== "REDIRECTED";

/**
 * The payload of a JWT (null: not one), not verified. It is base64url (`base64ToBytes` reads either alphabet, padding
 * optional): no `atob`, which not every React Native runtime has and which takes neither `-`/`_` nor a missing `=`.
 */
export function jwtPayload(token: string): { exp?: unknown; iat?: unknown; sub?: unknown } | null {
  const part = token.split(".")[1];
  if (!part) return null;
  try {
    const bytes = base64ToBytes(part);
    // Without a TextDecoder (older Hermes) the bytes are read as Latin-1: a non-ASCII claim would come out garbled,
    // but only `exp`, `iat` (numbers) and `sub` (compared to the user id, ASCII in Better Auth) are ever read.
    const text = typeof TextDecoder === "function" ? new TextDecoder().decode(bytes) : latin1(bytes);
    const p = JSON.parse(text) as unknown;
    return p && typeof p === "object" ? (p as { exp?: unknown; iat?: unknown; sub?: unknown }) : null;
  } catch {
    return null;
  }
}

function latin1(bytes: Uint8Array): string {
  let s = "";
  for (let i = 0; i < bytes.length; i += 4096) s += String.fromCharCode(...bytes.subarray(i, i + 4096));
  return s;
}

export class EmberAuthClient {
  private readonly base: string;
  private readonly origin: string | null;
  private readonly store: TokenStore;
  private readonly fetchImpl: typeof fetch;
  private readonly now: () => number;
  private readonly margin: number;
  private sessionToken: string | null = null;
  /** Whose session it is was read from the store, or a sign-in or sign-out said it: a read still on its way is void. */
  private decided = false;
  /** The store is taking a sign-in's session, which may be refused: until then nobody is told of it, or asks as it. */
  private writing: Promise<void> | null = null;
  /** `end`: when it ends on this device's clock, which may be wrong (`tokenEnd`). */
  private jwt: { token: string; end: number | null } | null = null;
  /** Requests numbered as sent, and the number of the one whose JWT is cached: an older answer never replaces a newer one. */
  private jwtSeq = 0;
  private jwtApplied = 0;
  private jwtInFlight: Promise<string | null> | null = null;
  /** The mint `jwtInFlight` is, when it is a `fresh` one (a plain call may join it; a fresh call joins only it). */
  private jwtInFlightFresh = false;
  private readonly grants: GrantStore | null;
  private grant: string | null = null;
  /** A grant came from this server once: only then is `x-ember-grant: none` sent (§5.1's gate). */
  private grantSeen = false;
  /**
   * From a reset until an answer to a request sent after it: `none` is sent, since a grant from before the write may be
   * in the Worker's cache, put there by the answer of a `/token` that was on its way.
   */
  private afterReset = false;
  /** Bumped by every reset (`set-auth-grant` empty): a `/token` answer sent under an older one is discarded. */
  private resetGen = 0;
  /** `x-ember-grant` is not sent (the option, or refused on the web). */
  private grantHeaderOff: boolean;
  /** A request with the header was answered: a later one that fails does not turn the header off. */
  private grantHeaderPasses = false;
  /** Until then the Worker's cache may hold a grant from before this client's last write (`LATE_GRANT_MS`). */
  private lateUntil = 0;
  /** The header's failure fallback runs (web only: native fetch has no CORS, and an offline phone must keep its grant). */
  private readonly grantHeaderFallback: boolean;
  /** The `/get-session` in flight, and the session token it was sent with. */
  private sessionInFlight: { token: string; p: Promise<{ user: AuthUser; session: Record<string, unknown> } | null> } | null = null;
  private state: AuthState = { status: "loading", user: null };
  private readonly listeners = new Set<() => void>();
  private readonly identityListeners = new Set<() => void>();
  /** @internal How many times the session became another one, or none (`bindEmberAuth`). */
  changes = 0;
  /** @internal How many times somebody else signed in than the last one, or than one who was not known; sign-outs in between or not. */
  people = 0;
  /** Whose the last session was, once it is over. */
  private last: { userId: string | undefined } | null = null;
  private readonly loaded: Promise<void>;

  constructor(private readonly opts: EmberAuthClientOptions) {
    const url = opts.url.replace(/\/+$/, "").replace(/^ws(s?):/, "http$1:");
    // `||` as Better Auth and the server resolve it (#293): an empty basePath is the default too.
    this.base = url + (opts.basePath || "/api/auth");
    this.origin = opts.origin === undefined ? new URL(url).origin : opts.origin;
    this.store = opts.tokenStore ?? defaultTokenStore();
    const f = opts.fetch ?? globalThis.fetch;
    this.fetchImpl = (input, init) => f(input, init);
    this.now = opts.now ?? Date.now;
    this.margin = opts.jwtRefreshMarginMs ?? 30_000;
    this.grants = opts.grantStore === false ? null : (opts.grantStore ?? memoryGrantStore());
    const page = (globalThis as { location?: { origin?: unknown } }).location?.origin;
    const web = typeof page === "string" && page !== "null";
    const mode = opts.grantHeader ?? "same-origin";
    this.grantHeaderOff = !this.grants || mode === "never" || (mode === "same-origin" && web && page !== new URL(url).origin);
    this.grantHeaderFallback = web;
    this.loaded = this.read().catch(() => this.readLater(250));
  }

  /** The stored session. A store that fails says nothing of it: rejects, and the state stays `loading`. */
  private async read(): Promise<void> {
    let t: string | null;
    try {
      t = await this.store.get();
    } catch (e) {
      const error = e instanceof Error ? e : new Error(String(e));
      if (!this.decided) this.setState({ status: "loading", user: null, error });
      throw error;
    }
    const grant = t && this.grants ? await this.grants.get().catch(() => null) : null;
    if (this.decided) return;
    this.decided = true;
    this.sessionToken = t;
    this.grant = grant;
    if (grant) this.grantSeen = true;
    this.setState(t ? { status: "signedIn", user: null } : { status: "signedOut", user: null });
    // In flight before `ready()` resolves: a `fetchToken()` made meanwhile waits for it (and its `set-auth-jwt`).
    if (t && this.opts.validateOnLoad !== false) void this.sharedSession(t).catch(() => undefined);
  }

  private readLater(ms: number): void {
    setTimeout(() => {
      if (!this.decided) void this.read().catch(() => this.readLater(Math.min(ms * 2, 30_000)));
    }, ms);
  }

  /** Once it is known whether there is a session, and which; rejects while the store fails. */
  private async known(): Promise<void> {
    await this.loaded;
    while (this.writing || !this.decided) await (this.writing ? this.writing.catch(() => undefined) : this.read());
  }

  /** Resolves once the stored session token was read (a store that fails is read again: `loading` until then). */
  ready(): Promise<void> {
    return this.loaded;
  }

  // ------------------------------------------------------------------------------------------- state

  getState = (): AuthState => this.state;

  subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => this.listeners.delete(listener);
  };

  /**
   * Called on sign-in, sign-up with a session, sign-out and detected revocation (not on the initial load, and not on a
   * re-issue of the same session, e.g. after `change-password` with `revokeOtherSessions`).
   */
  onIdentityChange(listener: () => void): () => void {
    this.identityListeners.add(listener);
    return () => this.identityListeners.delete(listener);
  }

  /** `changed`: it is another session, or none. */
  private setState(s: AuthState, changed = false): void {
    const error = (x: AuthState) => (x.status === "loading" ? x.error?.message : undefined);
    const same = s.status === this.state.status && s.user === this.state.user && error(s) === error(this.state);
    if (!same) this.state = s;
    const none = new Set<() => void>();
    const [plain, identity] = [same ? none : this.listeners, changed ? this.identityListeners : none];
    // At a sign-in a bound client goes first: it has to have left the user before when a plain listener asks it for something.
    // At a sign-out the screen goes first, or what it shows gets the error of who is not signed in.
    const [first, then] = s.status === "signedOut" ? [plain, identity] : [identity, plain];
    // (Copied when its turn comes: who is taken off by one of the first is not told.)
    try {
      for (const l of [...first]) l();
    } finally {
      for (const l of [...then]) l();
    }
  }

  /** @internal Whose session it is: the state's user, else the `sub` of the cached JWT. Undefined: nobody's, or not known. */
  userId(): string | undefined {
    const id = this.state.user?.id ?? (this.jwt ? jwtPayload(this.jwt.token)?.sub : undefined);
    return typeof id === "string" ? id : undefined;
  }

  /** `jwt`: the new session's first JWT, installed before anyone is told (a listener's `fetchToken()` finds it). */
  private async setSession(token: string | null, user: AuthUser | null, jwt?: string): Promise<void> {
    // (Two sign-ins at once: one after the other, so that what is put back below is what was there.)
    while (this.writing) await this.writing.catch(() => undefined);
    const before = this.sessionToken;
    const changed = token !== before;
    const { decided } = this;
    const userBefore = this.userId();
    this.decided = true;
    this.sessionToken = token;
    this.jwt = null;
    this.jwtInFlight = null;
    this.sessionInFlight = null;
    // A grant belongs to its session.
    if (changed) {
      this.afterReset = false;
      this.lateUntil = 0;
    }
    if (changed && this.grant !== null) {
      this.grant = null;
      void this.grants?.clear().catch(() => undefined);
    }
    if (token) {
      try {
        await (this.writing = this.store.set(token));
      } catch (e) {
        // Not signed in: it is who it was (whose JWT and grant are asked for again), and if that was not known, it is
        // read again.
        this.sessionToken = before;
        if (!decided) {
          this.decided = false;
          this.readLater(250);
        }
        throw e;
      } finally {
        this.writing = null;
      }
    } else await this.store.clear().catch(() => undefined);
    // Still this session (no sign-out or other sign-in while the store wrote) and no JWT fetched for it meanwhile.
    if (jwt && token && this.sessionToken === token && !this.jwt && !this.jwtInFlight) this.jwt = this.arrived(jwt);
    if (changed) {
      this.changes++;
      if (this.state.status === "signedIn") this.last = { userId: userBefore };
      if (token && this.last && (this.last.userId === undefined || this.last.userId !== user?.id)) this.people++;
    }
    this.setState(token ? { status: "signedIn", user } : { status: "signedOut", user: null }, changed);
  }

  // ------------------------------------------------------------------------------------------- http

  /**
   * Calls any Better Auth endpoint (`path` under the base path) with the bearer session token. A new `set-auth-token`
   * for the session still signed in is adopted as a re-issue of that session (see the module comment).
   */
  async request<T = unknown>(path: string, init: { method?: string; body?: unknown; query?: Record<string, string>; fresh?: boolean } = {}): Promise<{ status: number; data: T; headers: Headers }> {
    const { status, data, headers } = await this.exchange<T>(path, init);
    return { status, data, headers };
  }

  /** `request`, plus `resetHere`: this answer carried the reset (an empty `set-auth-grant`) it applied. */
  private async exchange<T>(path: string, init: { method?: string; body?: unknown; query?: Record<string, string>; fresh?: boolean }): Promise<{ status: number; data: T; headers: Headers; resetHere: boolean; seq: number }> {
    // (A sign-in needs no stored session.)
    await this.known().catch(() => undefined);
    const seq = ++this.jwtSeq;
    const method = init.method ?? (init.body === undefined ? "GET" : "POST");
    const headers: Record<string, string> = { accept: "application/json" };
    if (init.body !== undefined) headers["content-type"] = "application/json";
    if (this.sessionToken) headers.authorization = `Bearer ${this.sessionToken}`;
    if (this.origin && method !== "GET") headers.origin = this.origin;
    // The session this request runs as: a JWT in its answer is that session's, never the one signed in meanwhile.
    const sentSession = this.sessionToken;
    // And the reset it was sent under: a grant or JWT in an answer sent before a reset predates the write.
    const sentGen = this.resetGen;
    // The grant goes on `/token` and `/get-session` (G9); `fresh` sends `none` (the DO path), once this server sent a grant.
    const ofGrant = path === "/token" || path === "/get-session";
    const grantValue = !ofGrant || this.grantHeaderOff ? null : this.afterReset || (init.fresh && this.grantSeen) ? "none" : init.fresh ? null : this.grant;
    if (grantValue) headers["x-ember-grant"] = grantValue;
    let url = "";
    const send = () => {
      // Without the header the Worker may answer from its own cache, where a grant from before this client's write, or from
      // before what a `fresh` call is about, can be: with this query the Auth object answers, on both paths (docs/design/auth-refresh.md §5.1).
      const now = ofGrant && !headers["x-ember-grant"] && (grantValue === "none" || init.fresh || upFor() < this.lateUntil);
      const query = init.query || now ? "?" + new URLSearchParams({ ...init.query, ...(now && { disableCookieCache: "true" }) }).toString() : "";
      url = this.base + path + query;
      return this.fetchImpl(url, { method, headers, redirect: "manual", ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }) });
    };
    let res: Response;
    try {
      res = await send();
    } catch (e) {
      // A CORS refusal looks like a network failure: once more without the header.
      if (!grantValue || !this.grantHeaderFallback) throw e;
      delete headers["x-ember-grant"];
      res = await send();
      // Answered without it, and none was ever answered with it: refused. (A failed `none` says nothing: the next grant does.)
      if (grantValue !== "none" && !this.grantHeaderPasses) this.grantHeaderOff = true;
    }
    if (headers["x-ember-grant"]) this.grantHeaderPasses = true;
    // Before anything of it is read: another address may have answered, with a session of its own.
    const redirect = redirected(res, url, !this.opts.fetch);
    if (redirect) throw new AuthError(0, "REDIRECTED", `auth: ${path} answered ${redirect}`);
    const text = await res.text();
    let data: any = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = text;
    }
    const grant = res.headers.get("set-auth-grant");
    // Empty, on any answer: the caller wrote its own rows. The grant and the cached JWT go (this answer's own JWT, below,
    // was minted after the write), and a `/token` sent before this is discarded (`mintJwt`).
    const resetHere = grant === "" && !!sentSession && sentSession === this.sessionToken;
    if (resetHere) this.dropGrant();
    // Current: no reset since it was sent but its own (which it postdates).
    const current = sentSession !== null && sentSession === this.sessionToken && sentGen + (resetHere ? 1 : 0) === this.resetGen;
    const jwt = res.headers.get("set-auth-jwt");
    // A re-issue of the session still signed in (§15 row 23): checked and applied in this synchronous section, so no
    // sign-out or other sign-in can come between the check and the adoption. Only from a success that names the
    // signed-in user: a switch to another user's session (multi-session `set-active`, a magic link opened while signed
    // in) is not a re-issue, and is left alone as before.
    const issued = res.headers.get("set-auth-token");
    const reissued =
      res.ok && !!issued && !!sentSession && sentSession === this.sessionToken && issued !== sentSession && !NEW_SESSION_PATH.test(path) && this.namesSignedInUser(data, jwt);
    // A re-issuing answer's grant is not taken (its empty one, a reset, was applied above): the held one was bound to the
    // old token, and the next `/token` or `/get-session` under the new one brings its own. Its JWT is kept only if no
    // reset came since it was sent (`current`): one minted before the caller's write carries the old claims.
    const stored = reissued ? this.reissue(issued, current ? jwt : null, seq) : null;
    if (!reissued) {
      if (jwt && current) this.cacheJwt(jwt, seq);
      // (Answered without the header, only a `/token` whose grant goes on the next one: the Worker's cache was left as it was.)
      if (res.ok && current && !resetHere && ofGrant && (headers["x-ember-grant"] || (path === "/token" && grant))) this.afterReset = false;
      if (grant && res.ok && current && this.grants && (path === "/token" || path === "/get-session")) {
        this.grant = grant;
        this.grantSeen = true;
        void this.grants.set(grant).catch(() => undefined);
      } else if (grant === null && res.ok && current && (path === "/token" || path === "/get-session") && this.grant !== null) {
        // A `/token` or `/get-session` 200 that issued none (the mode off, a rollback, a claims payload too large for
        // one, no session): the held grant is not this session's latest, so it is not sent again.
        this.grant = null;
        void this.grants?.clear().catch(() => undefined);
      }
    }
    if (stored) await stored;
    if (!res.ok) {
      throw new AuthError(res.status, String(data?.code ?? `HTTP_${res.status}`), String(data?.message ?? res.statusText ?? "auth request failed"), res.status === 429 ? rateLimited(res).data : undefined);
    }
    return { status: res.status, data: data as T, headers: res.headers, resetHere, seq };
  }

  /**
   * Adopts `token` as a re-issue of the signed-in session (synchronously, with the caller's check): the answer's own JWT
   * (`jwt`, minted for the new token) or none, since the cached one names the old session; mints in flight under the old
   * token are not joined; the grant goes (it is bound to the old token). No state change and no identity listener: the
   * user is the same. Returns the SecureStore write, which a failure does not fail (the request it came on succeeded;
   * the new token stays in memory for this run).
   */
  private reissue(token: string, jwt: string | null, seq: number): Promise<void> {
    this.sessionToken = token;
    // Unconditionally, whatever `jwtApplied`: a JWT cached meanwhile came from a request sent with the old token (none
    // can be sent with the new one before this), so it names the old session.
    this.jwt = jwt ? this.arrived(jwt) : null;
    this.jwtApplied = Math.max(this.jwtApplied, seq);
    this.jwtInFlight = null;
    this.sessionInFlight = null;
    this.afterReset = false; // (What the Worker keeps is by session token too.)
    this.lateUntil = 0;
    if (this.grant !== null) {
      this.grant = null;
      void this.grants?.clear().catch(() => undefined);
    }
    return this.store.set(token).catch(() => undefined);
  }

  /**
   * The answer names the signed-in user: its body's `user.id` and its JWT's `sub`, each when present and at least one
   * present, equal the user the client knows (the state's, else the cached JWT's `sub`). Unknown on either side: no.
   */
  private namesSignedInUser(data: unknown, jwt: string | null): boolean {
    const known = this.userId();
    if (known === undefined) return false;
    const body = data && typeof data === "object" ? (data as { user?: { id?: unknown } | null }).user?.id : undefined;
    const sub = jwt ? jwtPayload(jwt)?.sub : undefined;
    if (body === undefined && sub === undefined) return false;
    return (body === undefined || body === known) && (sub === undefined || sub === known);
  }

  /** `token` as it is kept, its life counted from now (#819). */
  private arrived(token: string): { token: string; end: number | null } {
    return { token, end: tokenEnd(jwtPayload(token), this.margin, this.jwt ? { token: jwtPayload(this.jwt.token), end: this.jwt.end } : undefined, this.now()) };
  }

  /** Caches `token` unless a request sent after `seq` already cached its own (a fresh mint that overtook a plain one). */
  private cacheJwt(token: string, seq: number): boolean {
    if (seq < this.jwtApplied) return false;
    this.jwtApplied = seq;
    this.jwt = this.arrived(token);
    return true;
  }

  private dropGrant(): void {
    this.resetGen++;
    this.afterReset = true;
    this.lateUntil = upFor() + LATE_GRANT_MS;
    // A mint in flight stays: it sees the new generation and mints again, so whoever waits on it gets the new claims.
    this.jwt = null;
    if (this.grant !== null) {
      this.grant = null;
      void this.grants?.clear().catch(() => undefined);
    }
  }

  private async establish(r: { data: any; headers: Headers }): Promise<AuthUser | null> {
    const token = r.headers.get("set-auth-token") ?? (typeof r.data?.token === "string" ? r.data.token : null);
    const user = (r.data?.user ?? null) as AuthUser | null;
    if (token) {
      // The answer that started the session may carry its first JWT (Better Auth's jwt plugin, `set-auth-jwt`): kept,
      // so the socket's `fetchToken()` right after sign-in needs no `/token` round trip. (`request` saw it before the
      // session existed, and `setSession` drops the previous session's JWT.)
      // Only one for the user the answer names (never a JWT of the session the request was sent with); an answer
      // without a user cannot be checked, so its JWT is not kept (`/token` as before).
      const jwt = r.headers.get("set-auth-jwt");
      const mine = jwt && user?.id !== undefined && jwtPayload(jwt)?.sub === user.id ? jwt : undefined;
      await this.setSession(token, user, mine);
    }
    return user;
  }

  // ------------------------------------------------------------------------------------------- flows

  /** Email + password sign-up. Without a session in the answer (email verification required) the state stays signedOut. */
  async signUpEmail(input: { email: string; password: string; name: string; [field: string]: unknown }): Promise<AuthUser | null> {
    return this.establish(await this.request("/sign-up/email", { body: input }));
  }

  async signInEmail(input: { email: string; password: string; rememberMe?: boolean }): Promise<AuthUser | null> {
    return this.establish(await this.request("/sign-in/email", { body: input }));
  }

  /** Revokes the session on the server (best effort) and forgets it locally. */
  async signOut(): Promise<void> {
    await this.known().catch(() => undefined);
    if (this.sessionToken) await this.request("/sign-out", { body: {} }).catch(() => undefined);
    await this.setSession(null, null);
  }

  /**
   * Current session from the server; `null` (revoked/expired) signs out locally. Network errors throw. Calls made while
   * one is in flight for the same session share it.
   */
  async getSession(): Promise<{ user: AuthUser; session: Record<string, unknown> } | null> {
    await this.known();
    if (!this.sessionToken) return null;
    return this.sharedSession(this.sessionToken);
  }

  private sharedSession(token: string): Promise<{ user: AuthUser; session: Record<string, unknown> } | null> {
    if (this.sessionInFlight?.token === token) return this.sessionInFlight.p;
    const p = this.fetchSession(token).finally(() => {
      if (this.sessionInFlight?.p === p) this.sessionInFlight = null;
    });
    this.sessionInFlight = { token, p };
    return p;
  }

  private async fetchSession(token: string): Promise<{ user: AuthUser; session: Record<string, unknown> } | null> {
    let r: { data: { user: AuthUser; session: Record<string, unknown> } | null; headers: Headers };
    try {
      r = await this.request("/get-session");
    } catch (e) {
      if (isRevoked(e) && token === this.sessionToken) await this.setSession(null, null);
      throw e;
    }
    // Another session meanwhile, unless it is the one this very answer re-issued (its user is the state's).
    if (token !== this.sessionToken && (!this.sessionToken || r.headers.get("set-auth-token") !== this.sessionToken)) return r.data;
    if (!r.data?.user) {
      await this.setSession(null, null);
      return null;
    }
    this.setState({ status: "signedIn", user: r.data.user });
    return r.data;
  }

  /** The stored session token (opaque). Prefer `fetchToken()` for Ember calls. */
  async getSessionToken(): Promise<string | null> {
    await this.known();
    return this.sessionToken;
  }

  /**
   * A short-lived JWT for Ember (`new EmberClient({ auth: authClient.fetchToken })`), or null when signed out. It rejects
   * when that is not known (the store cannot be read).
   * Concurrent calls share one request. `{ fresh: true }` (what `EmberClient` asks after a `revoked` refusal) skips the
   * cache and a plain mint in flight, and makes the Auth DO mint it (`x-ember-grant: none`, once a grant was received).
   */
  fetchToken = async (opts?: { fresh?: boolean }): Promise<string | null> => {
    await this.known();
    if (!this.sessionToken) return null;
    const wantFresh = opts?.fresh === true;
    const cached = () => (!wantFresh && this.jwt && this.jwt.end !== null && this.jwt.end - this.margin > this.now() ? this.jwt.token : null);
    const joinable = () => (this.jwtInFlight && (!wantFresh || this.jwtInFlightFresh) ? this.jwtInFlight : null);
    if (cached()) return cached();
    if (joinable()) return joinable();
    // A `/get-session` in flight may bring one (`set-auth-jwt`): wait for it rather than asking `/token` too.
    const pending = this.sessionInFlight;
    if (!wantFresh && pending && pending.token === this.sessionToken) {
      await pending.p.catch(() => undefined);
      if (!this.sessionToken) return null;
      if (cached()) return cached();
      if (joinable()) return joinable();
    }
    const session = this.sessionToken;
    const p: Promise<string | null> = this.mintJwt(session, wantFresh).finally(() => {
      if (this.jwtInFlight === p) this.jwtInFlight = null;
    });
    this.jwtInFlight = p;
    this.jwtInFlightFresh = wantFresh;
    return p;
  };

  private async mintJwt(session: string, fresh: boolean): Promise<string | null> {
    try {
      for (let tries = 0; ; tries++) {
        const gen = this.resetGen;
        const r = await this.exchange<{ token?: string }>("/token", { fresh });
        const t = r.data?.token;
        if (!t) throw new AuthError(r.status, "NO_TOKEN", "auth: /token returned no token");
        if (session !== this.sessionToken) return t;
        // A reset arrived while it was in flight: its claims may predate the caller's write, so it is minted again; past
        // the budget it is answered but never cached (the next call mints).
        if (gen + (r.resetHere ? 1 : 0) !== this.resetGen) {
          if (tries < MAX_RESET_REMINTS) continue;
          return t;
        }
        // Overtaken: the newer JWT is the answer (never one minted before a revocation the newer one followed).
        if (!this.cacheJwt(t, r.seq) && this.jwt) return this.jwt.token;
        return t;
      }
    } catch (e) {
      if (isRevoked(e) && session === this.sessionToken) {
        await this.setSession(null, null);
        return null;
      }
      throw e;
    }
  }
}

export function createEmberAuthClient(opts: EmberAuthClientOptions): EmberAuthClient {
  return new EmberAuthClient(opts);
}

interface Binding {
  /** 0: none in place. */
  count: number;
  off: () => void;
  /**
   * What the client was last told: `changes` and `people` of then, and whether it was a sign-out (it has nobody's values,
   * and no source to get any). A binding without `initial` tells it nothing of what it missed.
   */
  told: { changes: number; people: number; signedOut: boolean };
}
/** By client and auth client: binding the same pair twice shares one listener. */
const bindings = new WeakMap<object, WeakMap<EmberAuthClient, Binding>>();

/**
 * Keeps `client`'s token source in step with `auth`: on sign-in/sign-out the client re-authenticates its open
 * sockets in place (`{t:"auth"}`) and its queries re-run under the new identity. `initial: true` also installs the
 * fetcher now (for a client created without `auth: authClient.fetchToken`). Returns an unsubscribe function.
 * Signed out, it is `setAuth(undefined)`: the snapshot cache is emptied too. A sign-in over another user's session is
 * given with `otherPerson`: nothing of that one is shown while the new token is asked for. So is one that happened while
 * the pair was not bound, by the next binding with `initial: true`.
 * The same pair bound more than once (`createEmberClient({ auth })` and `useEmberAuthToken`) calls `setAuth` once
 * per change; the listener goes with the last unsubscribe.
 */
export function bindEmberAuth(client: Pick<EmberClient, "setAuth">, auth: EmberAuthClient, opts: { initial?: boolean } = {}): () => void {
  let byAuth = bindings.get(client);
  if (!byAuth) bindings.set(client, (byAuth = new WeakMap()));
  let b = byAuth.get(auth);
  if (!b) byAuth.set(auth, (b = { count: 0, off: () => undefined, told: { changes: auth.changes, people: auth.people, signedOut: false } }));
  const mine = b;
  const follow = () => {
    const { told } = mine;
    const { changes, people } = auth;
    const signedOut = changes !== told.changes && auth.getState().status === "signedOut";
    if (!signedOut && !told.signedOut && people !== told.people) client.setAuth(auth.fetchToken, { otherPerson: true });
    else client.setAuth(signedOut ? undefined : auth.fetchToken);
    mine.told = { changes, people, signedOut };
  };
  if (opts.initial) follow();
  if (mine.count++ === 0) mine.off = auth.onIdentityChange(follow);
  let done = false;
  return () => {
    if (done) return;
    done = true;
    if (--mine.count > 0) return;
    mine.off();
  };
}
