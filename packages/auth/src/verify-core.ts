/**
 * `verify(token)` for the Ember Worker (PLAN §9):
 *   (a) short-lived JWT (jwt plugin, EdDSA) verified locally against a cached JWKS
 *       (embedded at deploy + refreshed on unknown `kid` / TTL);
 *   (b) signed cookie-cache value (`<project>.session_data`) in a request's cookies, verified locally with the secret (never
 *       with `ember.claims`: the cache has none of them, so (c)). Shown as a token it only says which session it is, and (c)
 *       answers: it does not say when the session was last seen, which a shard's revocation would have to know;
 *   (c) opaque session token → authoritative lookup in the Auth DO (or the identity project).
 * `sensitive` forces (c) for every token kind, so a revoked session is rejected immediately.
 *
 * Pure apart from `fetch`-style callbacks; no Cloudflare bindings here. Imports only `jose`: (b) gets Better Auth's
 * cookie-cache decoder from the caller (`readCookieCache`), so `remoteAuth` (`@freecorps/ember-auth/remote`, SSO) has
 * no Better Auth in its bundle. `verify.ts` is this with the decoder wired in.
 */
import { createLocalJWKSet, decodeJwt, decodeProtectedHeader, jwtVerify, type JSONWebKeySet, type JWTPayload } from "jose";
import type { Identity } from "./types.ts";

export type AuthVia = "jwt" | "cookie-cache" | "session";

/** Authoritative session as the Auth DO reports it. */
export type SessionInfo = {
  userId: string;
  sessionId: string;
  /** ms since epoch */
  expiresAt: number;
  email?: string;
  name?: string;
  emailVerified?: boolean;
  org?: string | null;
  /**
   * Only from the Auth DO of an app with `ember.claims` (#651): every claim that a JWT minted from this session now would
   * carry, registered names aside, the ones above included (the app may replace or remove them).
   */
  claims?: Record<string, unknown>;
};

/**
 * `renewal`: a credential that was accepted is asked about again, by the id of its session or API key (`TokenRenewal`). Its
 * `extend` is the credential itself when its client is there: a session is then looked up by it, as in a request of its own,
 * which may extend the session. A key never is (that would count a use): the Auth object tells the one id from the other.
 * Without a lookup by id (`lookupBySessionId: false`) it goes with the token, for the lookup to compare.
 */
export type SessionQuery = { token: string; renewal?: { sid?: string; used: boolean } } | { sessionId: string; renewal?: { extend?: string } } | { headers: [string, string][] };

/**
 * A Better Auth session as its API answers it (`get-session`, the session/user rows) → `SessionInfo`. The body may
 * come from another origin (`remoteAuth`): anything without a user id, a session id and a valid expiry is no session.
 */
export const toSessionInfo = (s: unknown): SessionInfo | null => {
  if (!s || typeof s !== "object") return null;
  const { session, user } = s as { session?: unknown; user?: unknown };
  if (!session || typeof session !== "object" || !user || typeof user !== "object") return null;
  const se = session as Record<string, unknown>;
  const u = user as Record<string, unknown>;
  if (typeof u.id !== "string" || !u.id || typeof se.id !== "string" || !se.id) return null;
  const exp = se.expiresAt;
  const expiresAt = typeof exp === "string" || typeof exp === "number" || exp instanceof Date ? new Date(exp).getTime() : NaN;
  if (Number.isNaN(expiresAt)) return null;
  const org = se.activeOrganizationId;
  const info: SessionInfo = {
    userId: u.id,
    sessionId: se.id,
    expiresAt,
    emailVerified: Boolean(u.emailVerified),
    org: typeof org === "string" ? org : null,
  };
  if (typeof u.email === "string") info.email = u.email;
  if (typeof u.name === "string") info.name = u.name;
  return info;
};

/** Better Auth's `getCookieCache` (`better-auth/cookies`), as (b) calls it. */
export type CookieCacheReader = (
  headers: Headers,
  opts: { secret: string; strategy: "compact" | "jwe"; cookiePrefix: string; isSecure: boolean },
) => Promise<unknown>;

export interface VerifierConfig {
  /** Expected `iss` (and `aud`) of Ember JWTs; omit to skip the check (keys are per project anyway). */
  issuer?: string | null;
  audience?: string | null;
  jwks: {
    /** Embedded at deploy (`EMBER_AUTH_JWKS`): first verifies need no fetch at all. */
    static?: JSONWebKeySet | null;
    fetch: () => Promise<JSONWebKeySet>;
    /** How old the set that `fetch` answers may be (`remoteAuth`: the origin's Worker answers a copy). Default 0. */
    copyMs?: number;
    /** Re-fetch even with known kids after this long (default 15 min). */
    ttlMs?: number;
    /** Minimum gap between fetches triggered by unknown kids (default 30 s). */
    cooldownMs?: number;
    /**
     * Auth shards (#217 c4a): one key cache per shard, fetched from that shard; a token's `kid` names its shard
     * (`shardOfKid`: the kid's tag mod N, untagged 0). `fetch` is then unused.
     */
    shards?: { n: number; fetch: (shard: number) => Promise<JSONWebKeySet>; shardOfKid: (kid: string | undefined) => number };
  };
  /** (b) cookie cache; null when not available (SSO). */
  cookie?: { secret: string; prefix: string; strategy: "compact" | "jwe" } | null;
  /** Decoder for (b) (`verify.ts` passes Better Auth's); without one a cookie cache is treated as absent. */
  readCookieCache?: CookieCacheReader;
  /** (c) authoritative lookup. `refused`: called when whoever has the sessions says that this one is none (`VerifyOptions.refused`). */
  lookup: (q: SessionQuery, o: { sensitive: boolean; refused?: (() => void) | undefined; waitUntil?: VerifyOptions["waitUntil"] | undefined }) => Promise<SessionInfo | null>;
  /** Treat every verify as sensitive (always (c)). */
  sensitive?: boolean;
  /**
   * The app has `ember.claims`: (b) is not used, since a cookie cache has none of what it returns (#651). A cached session
   * is looked up instead, as for `sensitive`. The value is how long, in seconds, what a session token answered may be used
   * (`ember.jwtTtl`): its identity ends then, or with the session, as a JWT minted now would.
   */
  appClaims?: number;
  /** Can the lookup resolve `{ sessionId }`? (false for SSO: sensitive + JWT fails closed, unless `sessionCheck`). */
  lookupBySessionId?: boolean;
  /**
   * Sensitive check of a JWT's session where there is no local session store (`remoteAuth({ sessionLookup })`, L14):
   * asks the origin whether the session `sid` of user `sub` is alive. True lets the JWT's own identity through (its
   * claims, `iat` included); false or a JWT without `sid` → null; a throw (the origin could not answer) propagates:
   * could not check, never invalid (#424). Takes precedence over `lookup({ sessionId })`.
   */
  sessionCheck?: (claims: JWTPayload & { sub: string; sid: string }) => Promise<boolean>;
  now?: () => number;
}

export type VerifyOptions = {
  sensitive?: boolean;
  /**
   * The request's `ExecutionContext.waitUntil` (the Worker's `ctx`, or the Durable Object's `state`). The refresh of a
   * JWKS older than `ttlMs` runs in the background, handed to it: workerd cancels unregistered work when the response
   * ends. Without it no background refresh starts (a cancelled one would only be retried by every later request); the
   * cached keys keep verifying and an unknown `kid` still fetches on demand.
   */
  waitUntil?: (p: Promise<unknown>) => void;
  /**
   * A socket's token is asked about again (`EmberAuthHook.renews`), and this is whose it was. It is checked by its id, as a
   * JWT minted from it is: an API key is not used up by it, and a session is extended only if its client `used` the socket.
   */
  renewal?: { subject: string; sid?: string; used: boolean };
  /** The address that the client connects from, where it is known: `remoteAuth` counts by it the session tokens that its origin refuses (#674). */
  client?: string;
  /** @internal The origin was asked about this token, and refused it. */
  refused?: () => void;
};
export type VerifyResult = { identity: Identity; via: AuthVia };

const STANDARD_CLAIMS = new Set(["iss", "aud", "iat", "exp", "nbf", "jti", "sub"]);

const b64urlJson = (s: string): unknown => {
  if (!/^[A-Za-z0-9_-]+$/.test(s)) return undefined;
  try {
    const bin = atob(s.replaceAll("-", "+").replaceAll("_", "/") + "===".slice((s.length + 3) % 4));
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(bin, (c) => c.charCodeAt(0))));
  } catch {
    return undefined;
  }
};

export type TokenKind = "jwt" | "cookie-cache" | "session-token";

export function classifyToken(token: string): TokenKind {
  const parts = token.split(".");
  if (parts.length === 3) {
    try {
      decodeProtectedHeader(token);
      return "jwt";
    } catch {
      /* fallthrough */
    }
  }
  if (parts.length === 5) return "cookie-cache"; // JWE cookie cache
  const decoded = parts.length === 1 ? b64urlJson(token) : undefined;
  if (decoded && typeof decoded === "object" && "session" in decoded) return "cookie-cache";
  return "session-token";
}

/** `until`: the latest `exp` it may have (`VerifierConfig.appClaims`). */
const sessionIdentity = (s: SessionInfo, issuer: string | null | undefined, until = Infinity): Identity => {
  const claims: Record<string, unknown> = { ...s.claims, ...(s.sessionId ? { sid: s.sessionId } : {}) };
  if (!s.claims) {
    if (s.email !== undefined) claims.email = s.email;
    if (s.name !== undefined) claims.name = s.name;
    if (s.emailVerified !== undefined) claims.emailVerified = s.emailVerified;
    if (s.org) claims.org = s.org;
  }
  const id: Identity = { subject: s.userId, exp: Math.min(Math.floor(s.expiresAt / 1000), until), claims };
  if (issuer) id.issuer = issuer;
  return id;
};

/**
 * A token's check could not be made (#424): the session store, the origin's session lookup or the signing keys could
 * not be reached. Thrown, never answered as null (null means invalid): the Ember Worker answers 503
 * `auth_unavailable`, not 401, and the call fails closed. `code` says so to any other caller.
 */
export const authUnavailable = (why: string): Error => Object.assign(new Error(`AuthUnavailable: ${why}`), { name: "AuthUnavailable", code: "AuthUnavailable" });

/** `authUnavailable` for what anyone can send as often as they like: the runtime then neither logs it nor tells `onError` (`unreported`). */
const authUnavailableUnreported = (why: string): Error => Object.assign(authUnavailable(why), { unreported: true });

/**
 * How far the issuer's clock may be from this one's when a token's `iat` (whole seconds) is held against the start of a JWKS
 * fetch (`keyCache`).
 */
const IAT_SKEW_MS = 5_000;

/** What a JWT says of itself, its signature not looked at: null when no key could make it valid here (`jwtVerify`'s own checks). */
function claimsToCheck(token: string, opts: { issuer?: string; audience?: string }): JWTPayload | null {
  let p: JWTPayload;
  try {
    p = decodeJwt(token);
  } catch {
    return null;
  }
  if (opts.issuer !== undefined && p.iss !== opts.issuer) return null;
  if (opts.audience !== undefined && !(Array.isArray(p.aud) ? p.aud : [p.aud]).includes(opts.audience)) return null;
  if (typeof p.exp === "number" && p.exp * 1000 <= Date.now()) return null;
  return p;
}

/** What a credential is made of (`verifyDetailed`): visible ASCII, nothing a header could refuse. */
const VISIBLE_ASCII = /^[\x21-\x7e]+$/;

/** How old a copy `/jwks` is answered from (`publicJwks`): a key rotated in shows in it that much later at most. */
export const JWKS_COPY_MS = 60_000;

/** A JWKS fetch older than this is taken as lost (its request ended and cut it short): a new one may start. */
const STUCK_REFRESH_MS = 10_000;

/** How often a request waiting on another request's JWKS fetch looks whether it has settled. */
const JOIN_POLL_MS = 10;

/** Waits for `p` (its outcome ignored), at most `ms`: a request never waits on a fetch longer than that. */
async function settledWithin(p: Promise<unknown>, ms: number): Promise<void> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([p.catch(() => undefined), new Promise<void>((r) => (timer = setTimeout(r, Math.max(0, ms))))]);
  clearTimeout(timer);
}

/**
 * Resolves once `done()` holds (looked at every `JOIN_POLL_MS`), at most `ms` later. How a request waits on a fetch
 * another request started: never by awaiting that request's promise. In workerd its continuation would then run in
 * the starter's I/O context (`Cannot perform I/O on behalf of a different request` on the waiter's next fetch or
 * stub call), and hang if the starter ends first. The fetch publishes plain values (`set`), read here on the
 * waiter's own timers.
 */
export function until(done: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + Math.max(0, ms);
  return new Promise<void>((resolve) => {
    const look = () => (done() || Date.now() >= deadline ? resolve() : void setTimeout(look, JOIN_POLL_MS));
    look();
  });
}

/**
 * One issuer's key cache: its set (embedded, then fetched), the unknown-kid and TTL refreshes, `publicJwks`. The
 * verifier holds one; on Auth shards (#217 c4a) one per shard, each fetching from its own shard.
 */
function keyCache(fetchKeys: () => Promise<JSONWebKeySet>, initial: JSONWebKeySet | null, o: { now: () => number; ttl: number; cooldown: number; copy: number; stats: { jwksFetches: number } }) {
  const { now, ttl, cooldown, copy, stats } = o;
  let raw: JSONWebKeySet | null = initial;
  let set = raw ? createLocalJWKSet(raw) : null;
  let fetchedAt = raw ? now() : 0;
  /** `set` has every key published before this: when its fetch began, less the age of its answer (`copyMs`). Embedded keys: not known. */
  let askedAt = -Infinity;
  /** The last line about a `kid` that could not be looked up. */
  let toldAt = -Infinity;
  /** `raw` came from `jwks.fetch` (the issuer's current set), not from the deploy-time copy. */
  let fetched = false;
  let lastAttempt = 0;
  /**
   * The last fetch that settled failed (threw, or answered no usable set): an unknown `kid` then could not be checked
   * (#424), not found invalid. Cleared by the next one that publishes a set.
   */
  let lastFailed = false;
  /** Start of the last TTL refresh: a failed or lost one is retried after `cooldown`, not per request. */
  let lastStale = -Infinity;
  let inflight: Promise<void> | null = null;
  let inflightAt = 0;
  /** Bumped by every fetch and by `reset()`: only the newest fetch publishes its set and clears `inflight`. */
  let gen = 0;

  /**
   * The fetch under way, unless it started over `STUCK_REFRESH_MS` ago: one started by a request that has ended may
   * have been cut short with it and never settle, and must not hold every later refresh (nor be awaited forever).
   */
  const pending = (): Promise<void> | null => {
    if (inflight && now() - inflightAt > STUCK_REFRESH_MS) inflight = null;
    return inflight;
  };

  /** Until the fetch `running` (another request's) has settled or is taken as lost, at most `STUCK_REFRESH_MS`. */
  const join = (running: Promise<void>): Promise<void> => until(() => pending() !== running, STUCK_REFRESH_MS - (now() - inflightAt));

  /**
   * `cooled`: the fetch counts toward the unknown-kid cooldown. The TTL and `/jwks` refreshes do not: they may run
   * detached from any request (and be cut short with it), and must not hold back the fetch a token with a new kid needs.
   */
  const refresh = (cooled = true): Promise<void> => {
    if (cooled) lastAttempt = now();
    const running = pending();
    // Another request's fetch: joined by its outcome, never by its promise (`until`).
    if (running) return join(running);
    inflightAt = now();
    const mine = ++gen;
    const began = now();
    const p: Promise<void> = (async () => {
      stats.jwksFetches++;
      try {
        const next = await fetchKeys();
        // Superseded (taken as lost and a newer fetch started, or a `reset()` since): its older set is not published.
        if (mine === gen) {
          if (!next || !Array.isArray(next.keys)) throw new Error("auth: the JWKS answered no key set");
          // Built first: a malformed set throws here and replaces nothing.
          set = createLocalJWKSet(next);
          raw = next;
          fetchedAt = now();
          askedAt = began - copy;
          fetched = true;
          lastFailed = false;
        }
      } catch (e) {
        if (mine === gen) lastFailed = true;
        throw e;
      } finally {
        // Only this fetch's own slot (a newer one may have replaced it).
        if (mine === gen) inflight = null;
      }
    })();
    inflight = p;
    return p;
  };

  /**
   * The TTL refresh, in the background of the request (`waitUntil`). Not started without `waitUntil`: workerd would
   * cancel it with the response, and every later request would start it again (one Auth DO call per request, or per
   * `STUCK_REFRESH_MS` once taken as lost). One that fails, or is lost anyway, is retried after `cooldown`.
   */
  const staleRefreshDue = () => now() - fetchedAt > ttl && !pending() && now() - lastStale >= cooldown;
  const refreshInBackground = (waitUntil: ((p: Promise<unknown>) => void) | undefined) => {
    if (!waitUntil || !staleRefreshDue()) return;
    lastStale = now();
    const p = refresh(false).catch(() => undefined);
    try {
      waitUntil(p);
    } catch {
      // The context is gone (waitUntil after the response): the fetch may be cut short; `lastStale` spaces retries.
    }
  };

  /**
   * What a token is whose `kid` the set in hand lacks, when no fetch may start for it: invalid if that set was asked for
   * after the token was issued, and else not known (#428), for its key may have come since. Anyone can use up the fetches
   * with random kids, and a 401 would sign out the people whose key was just rotated in: their client renews the token
   * once, has one of the same key, and gives up; after a 503 it comes back. Each token still gets its answer: from the
   * first fetch after it was issued. Only where the issuer is pinned: without one, a JWT of another system (a webhook's)
   * cannot be told from the app's, and an HTTP route runs without an identity for it.
   */
  const unknownKid = (claims: JWTPayload, opts: { issuer?: string }, arrived: number): null => {
    if (opts.issuer === undefined || typeof claims.iat !== "number") return null;
    if (askedAt >= arrived || claims.iat * 1000 < askedAt - IAT_SKEW_MS) return null;
    if (now() - toldAt >= cooldown) {
      toldAt = now();
      console.error(`ember: auth: a token names a signing key that the last JWKS lacks, and is newer than it: answered "could not be checked" until the next fetch (one per ${cooldown / 1000} s). A key was just rotated in, or someone sends made-up keys`);
    }
    throw authUnavailableUnreported("unknown signing key, and the JWKS was fetched before the token was issued");
  };

  async function verifyJwt(token: string, opts: { issuer?: string; audience?: string }, waitUntil?: (p: Promise<unknown>) => void): Promise<JWTPayload | null> {
    const arrived = now();
    // A fetch that is awaited here is handed to `waitUntil` too: one that outlives this request (its wait, its response, a
    // caller that hung up) still lands, instead of being cut short with it, which would leave everybody without its keys.
    const owned = (p: Promise<void>): Promise<void> => {
      try {
        waitUntil?.(p.catch(() => undefined));
      } catch {
        // The context is gone: the fetch is only awaited.
      }
      return settledWithin(p, STUCK_REFRESH_MS);
    };
    if (!set) {
      // No keys yet.
      await owned(refresh());
    }
    // Stale keys keep verifying while the refresh runs (stale-while-revalidate): a rotated-out key is still published
    // for its grace period, so the old set is never wrong, only possibly missing a new kid (handled below).
    else refreshInBackground(waitUntil);
    // No key at all (a cold isolate without embedded keys, whose fetch failed): no signature can be checked.
    if (!set) throw authUnavailable("no signing keys: the JWKS could not be fetched");
    const used = set;
    try {
      return (await jwtVerify(token, used, opts)).payload;
    } catch (e) {
      if ((e as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") return null;
      // One that no key could make valid (another issuer's, an expired one) asks for no key.
      const claims = claimsToCheck(token, opts);
      if (!claims) return null;
      // A refresh already running (the TTL one) may bring the kid, or one has landed meanwhile: that set is tried
      // before the cooldown applies.
      const running = pending();
      if (running) await join(running);
      // Nothing new (none ran, or the one awaited failed — e.g. the TTL refresh, which does not count toward the
      // cooldown) and nothing still running: a fetch of our own, spaced like any.
      if (set === used && !pending()) {
        // A set past its TTL is refreshed here, within the request (none ran in the background without `waitUntil`):
        // the unknown-kid cooldown does not hold it back, the TTL refresh's own spacing does.
        if (staleRefreshDue()) {
          lastStale = now();
          await owned(refresh(false));
        } else if (now() - lastAttempt < cooldown) {
          // Within the cooldown of a fetch that failed: the kid could not be looked up (#424); of one that answered: `unknownKid`.
          if (lastFailed) throw authUnavailable("unknown signing key, and the JWKS could not be refreshed");
          return unknownKid(claims, opts, arrived);
        } else await owned(refresh());
      }
      try {
        return (await jwtVerify(token, set, opts)).payload;
      } catch (e2) {
        // A token the new set refuses: invalid.
        if ((e2 as { code?: string }).code !== "ERR_JWKS_NO_MATCHING_KEY") return null;
        // Still the set that lacked the kid, because the refresh failed or never settled: could not check (#424).
        if (set === used && (lastFailed || pending())) throw authUnavailable("unknown signing key, and the JWKS could not be refreshed");
        // The refresh answered without the kid: invalid, unless it was another request's, from before the token (#428).
        return unknownKid(claims, opts, arrived);
      }
    }
  }

  return {
    verifyJwt,
    raw: () => raw,
    /**
     * The fetched set, fetched now when missing or older than `maxAge`, or when empty and `emptyStale` (a shard that has
     * minted no key yet publishes its first at once, as the Auth DO's own `/jwks` does at N = 1); null when that fetch
     * failed.
     */
    async current(maxAge: number, emptyStale = false): Promise<JSONWebKeySet | null> {
      if (!fetched || now() - fetchedAt > maxAge || (emptyStale && raw?.keys.length === 0)) await settledWithin(refresh(false), STUCK_REFRESH_MS);
      return fetched && raw && now() - fetchedAt <= maxAge ? raw : null;
    },
    reset(staticKeys: JSONWebKeySet | null) {
      raw = staticKeys;
      set = raw ? createLocalJWKSet(raw) : null;
      fetchedAt = raw ? now() : 0;
      askedAt = -Infinity;
      fetched = false;
      lastAttempt = 0;
      lastFailed = false;
      lastStale = -Infinity;
      // A fetch in flight from before the reset neither publishes its set nor holds the next refresh.
      gen++;
      inflight = null;
    },
  };
}

/** `/jwks` on Auth shards (#217 c4a): a shard's set could not be fetched, so no union is answered (never a partial one). */
export class JwksUnavailable extends Error {
  constructor(readonly shards: number[]) {
    super(`the JWKS of Auth shard(s) ${shards.join(", ")} could not be fetched`);
    this.name = "JwksUnavailable";
  }
}

export function createVerifier(cfg: VerifierConfig) {
  const now = cfg.now ?? Date.now;
  const ttl = cfg.jwks.ttlMs ?? 15 * 60_000;
  const cooldown = cfg.jwks.cooldownMs ?? 30_000;
  const stats = { jwksFetches: 0 };
  const shards = cfg.jwks.shards;
  const opts = { now, ttl, cooldown, copy: cfg.jwks.copyMs ?? 0, stats };
  /** The embedded keys a cache starts from: at N > 1, the ones whose `kid` names its shard. */
  const initial = (k: number, keys: JSONWebKeySet | null | undefined): JSONWebKeySet | null =>
    !keys ? null : !shards ? keys : { ...keys, keys: keys.keys.filter((j) => shards.shardOfKid(j.kid) === k) };
  const caches = shards ? Array.from({ length: shards.n }, (_, k) => keyCache(() => shards.fetch(k), initial(k, cfg.jwks.static), opts)) : [keyCache(cfg.jwks.fetch, cfg.jwks.static ?? null, opts)];
  /** A token's cache: the shard its `kid` names (untagged: shard 0), checked against that shard's keys only. */
  const cacheOf = (token: string) => {
    if (!shards) return caches[0]!;
    let kid: string | undefined;
    try {
      kid = decodeProtectedHeader(token).kid;
    } catch {
      kid = undefined;
    }
    return caches[shards.shardOfKid(kid)] ?? caches[0]!;
  };
  const verifyOpts: { issuer?: string; audience?: string } = {};
  if (cfg.issuer) verifyOpts.issuer = cfg.issuer;
  if (cfg.audience) verifyOpts.audience = cfg.audience;
  const verifyJwt = (token: string, waitUntil?: (p: Promise<unknown>) => void) => cacheOf(token).verifyJwt(token, verifyOpts, waitUntil);

  async function fromSession(q: SessionQuery, sensitive: boolean, expectUser?: string, o: VerifyOptions = {}): Promise<VerifyResult | null> {
    // From before the question: what is said may be as old as that, and a slow answer must not outlast a newer one.
    const asked = now();
    const s = await cfg.lookup(q, { sensitive, refused: o.refused, waitUntil: o.waitUntil });
    if (!s || s.expiresAt <= now()) return null;
    if (expectUser !== undefined && s.userId !== expectUser) return null;
    const until = cfg.appClaims === undefined ? undefined : Math.floor(asked / 1000) + cfg.appClaims;
    return { identity: sessionIdentity(s, cfg.issuer, until), via: "session" };
  }

  async function cookieCachePayload(headers: Headers, secure: boolean | "both") {
    const read = cfg.readCookieCache;
    if (!cfg.cookie || !read) return null;
    const base = { secret: cfg.cookie.secret, strategy: cfg.cookie.strategy, cookiePrefix: cfg.cookie.prefix };
    for (const isSecure of secure === "both" ? [true, false] : [secure]) {
      const p = await read(headers, { ...base, isSecure }).catch(() => null);
      if (p) return p as { session: Record<string, unknown> & { id: string; userId: string; expiresAt: Date | string }; user: Record<string, unknown> & { id: string } };
    }
    return null;
  }

  async function fromCookieCache(headers: Headers, secure: boolean | "both", ask: boolean, sensitive: boolean): Promise<VerifyResult | null | undefined> {
    const p = await cookieCachePayload(headers, secure);
    if (!p) return undefined;
    if (ask || sensitive || cfg.appClaims) return fromSession({ sessionId: p.session.id }, sensitive, p.user.id);
    const org = p.session.activeOrganizationId;
    return {
      identity: sessionIdentity(
        {
          userId: p.user.id,
          sessionId: p.session.id,
          expiresAt: new Date(p.session.expiresAt).getTime(),
          email: p.user.email as string,
          name: p.user.name as string,
          emailVerified: Boolean(p.user.emailVerified),
          org: typeof org === "string" ? org : null,
        },
        cfg.issuer,
      ),
      via: "cookie-cache",
    };
  }

  async function verifyDetailed(token: string, o: VerifyOptions = {}): Promise<VerifyResult | null> {
    // Session tokens, API keys, JWTs and cookie-cache values are visible ASCII: anything else (a newline or NUL from
    // `?token=`, a space) is no credential, answered invalid before any lookup, never "could not check" (#424).
    if (!token || !VISIBLE_ASCII.test(token)) return null;
    const sensitive = o.sensitive ?? cfg.sensitive ?? false;
    const kind = classifyToken(token);
    if (kind === "jwt") {
      const payload = await verifyJwt(token, o.waitUntil);
      if (!payload || typeof payload.sub !== "string") return null;
      if (sensitive) {
        if (typeof payload.sid !== "string" || !payload.sid) return null;
        if (cfg.sessionCheck) {
          // A throw (the origin could not answer) propagates: could not check (#424).
          const alive = await cfg.sessionCheck(payload as JWTPayload & { sub: string; sid: string });
          if (!alive) return null;
        } else {
          if (cfg.lookupBySessionId === false) return null;
          const live = await fromSession({ sessionId: payload.sid }, true, payload.sub);
          // The session is live, but the token still says when it was issued: a shard's revocation reads it.
          if (live && typeof payload.iat === "number") live.identity.iat = payload.iat;
          // So it ends with the token too: who may do what by `ember.claims` is never vouched for beyond it.
          if (live && cfg.appClaims && typeof payload.exp === "number") live.identity.exp = Math.min(live.identity.exp ?? payload.exp, payload.exp);
          return live;
        }
      }
      const claims: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(payload)) if (!STANDARD_CLAIMS.has(k)) claims[k] = v;
      const identity: Identity = { subject: payload.sub, claims };
      if (typeof payload.iss === "string") identity.issuer = payload.iss;
      if (typeof payload.exp === "number") identity.exp = payload.exp;
      if (typeof payload.iat === "number") identity.iat = payload.iat;
      return { identity, via: "jwt" };
    }
    if (kind === "cookie-cache") {
      if (!cfg.cookie) return null;
      const headers = new Headers({ cookie: `${cfg.cookie.prefix}.session_data=${token}` });
      return (await fromCookieCache(headers, false, true, sensitive)) ?? null;
    }
    const { renewal } = o;
    if (renewal?.sid && cfg.lookupBySessionId !== false) return fromSession({ sessionId: renewal.sid, renewal: renewal.used ? { extend: token } : {} }, sensitive, renewal.subject);
    return fromSession({ token, ...(renewal && cfg.lookupBySessionId === false ? { renewal } : {}) }, sensitive, renewal?.subject, o);
  }

  /**
   * Resolve a whole request: `Authorization: Bearer` (any token kind), else the cookie cache,
   * else the session cookie (DO lookup).
   */
  async function verifyRequestDetailed(request: Request, o: VerifyOptions = {}): Promise<VerifyResult | null> {
    const authz = request.headers.get("authorization");
    if (authz?.toLowerCase().startsWith("bearer ")) return verifyDetailed(authz.slice(7).trim(), o);
    const cookie = request.headers.get("cookie");
    if (!cookie || !cfg.cookie) return null;
    const sensitive = o.sensitive ?? cfg.sensitive ?? false;
    // Only the cookie-cache variant(s) the request carries are decoded (none: no work at all).
    // (No "=" in the name: a chunked cache is `<name>.0=`, `<name>.1=`…)
    const name = `${cfg.cookie.prefix}.session_data`;
    const hasToken = cookie.includes(`${cfg.cookie.prefix}.session_token=`);
    // `ember.claims`: the session cookie next to the cache says which session it is, as when there is no cache.
    if (cookie.includes(name) && !(cfg.appClaims && hasToken)) {
      const secure = cookie.includes(`__Secure-${name}`);
      const plain = cookie.split(";").some((c) => c.trimStart().startsWith(name));
      const cached = await fromCookieCache(request.headers, secure && plain ? "both" : secure, false, sensitive);
      if (cached !== undefined) return cached;
    }
    if (!hasToken) return null;
    return fromSession({ headers: [["cookie", cookie]] }, sensitive);
  }

  return {
    verifyDetailed,
    verifyRequestDetailed,
    async verify(token: string, o?: VerifyOptions): Promise<Identity | null> {
      return (await verifyDetailed(token, o))?.identity ?? null;
    },
    async verifyRequest(request: Request, o?: VerifyOptions): Promise<Identity | null> {
      return (await verifyRequestDetailed(request, o))?.identity ?? null;
    },
    /** Current JWKS (for tests and `ember deploy` embedding); on Auth shards the caches' union, shard by shard. */
    jwks: (): JSONWebKeySet | null => {
      if (!shards) return caches[0]!.raw();
      const all = caches.map((c) => c.raw());
      return all.some((r) => r) ? { keys: all.flatMap((r) => r?.keys ?? []) } : null;
    },
    /**
     * The issuer's JWKS as last fetched, fetched now when missing or older than `maxAgeMs` (default 60 s, so a
     * rotation in another isolate shows within a minute): what `<basePath>/jwks` answers in the Worker without a
     * round trip to the Auth DO. Null when the fetch fails or the set has no key yet (Better Auth answers then).
     */
    async publicJwks(maxAgeMs = JWKS_COPY_MS): Promise<JSONWebKeySet | null> {
      const maxAge = Math.min(maxAgeMs, ttl);
      if (!shards) {
        const raw = await caches[0]!.current(maxAge);
        // Still too old (the fetch failed): Better Auth answers, never a set that may miss a rotated-in key.
        return raw && raw.keys.length > 0 ? raw : null;
      }
      // Auth shards: every shard's set, fetched in parallel over its own cache; one that cannot be fetched fails the
      // whole answer (`JwksUnavailable`). A shard with no key yet signs nothing and adds none.
      const sets = await Promise.all(caches.map((c) => c.current(maxAge, true)));
      const missing = sets.flatMap((r, k) => (r ? [] : [k]));
      if (missing.length) throw new JwksUnavailable(missing);
      return { keys: sets.flatMap((r) => r!.keys) };
    },
    stats: () => ({ ...stats }),
    /** Drop cached keys (tests / forced rotation). */
    reset(staticKeys?: JSONWebKeySet | null) {
      caches.forEach((c, k) => c.reset(initial(k, staticKeys)));
      stats.jwksFetches = 0;
    },
  };
}

export type Verifier = ReturnType<typeof createVerifier>;
