/**
 * `@freecorps/ember-auth/remote`: `remoteAuth` alone, for a Worker whose users live in another project (SSO, `auth:
 * { from }`, PLAN §21) or in the backend an app is moving from (L14). Imports `jose`, the session lookup and the
 * verifier core: no Better Auth (that is ~750 KiB the SSO Worker does not bundle nor evaluate at cold start).
 * `@freecorps/ember-auth/worker` re-exports the same `remoteAuth`.
 */
import { env as workerEnv } from "cloudflare:workers";
import { decodeJwt, type JSONWebKeySet } from "jose";
import type { AuthEnv } from "./define.ts";
import { countedAddress, REFUSED_PER_MINUTE, RefusedChecks } from "./refused-checks.ts";
import { createSessionCheck, type SessionLookupSettings } from "./remote-session.ts";
import { authBasePath } from "./types.ts";
import { authUnavailable, classifyToken, createVerifier, JWKS_COPY_MS, toSessionInfo, type SessionInfo, type Verifier, type VerifyOptions, type VerifyResult } from "./verify-core.ts";

export interface SsoSettings {
  /** URL of the identity project (its Worker serves `<from>/api/auth/jwks`). */
  from: string;
  basePath?: string;
  /** Expected issuer (`ember.json` `auth.issuer`): what the origin puts in `iss`. Default: origin of `from`. `null` skips the check. */
  issuer?: string | null;
  jwks?: JSONWebKeySet;
  sensitive?: boolean;
  fetch?: typeof fetch;
  /**
   * Session check at the origin for `sensitive` calls with a JWT (PLAN §22 L14): without it a sensitive check of a
   * JWT fails closed (there is no session-by-id endpoint to ask). `{ url, secretEnv? }` POSTs a signed `{ sid, sub }`
   * to the origin (`@freecorps/ember-auth/session-lookup` has its side); a function is a custom integration. The answer
   * is about the session alone: the function runs with the claims that the JWT was minted with, up to its lifetime old. A
   * session token is exchanged at each check instead, `sensitive` or not, for a JWT made from the session as it is then
   * (an Ember origin; another one by what its `/token` does), so its claims are those of now.
   */
  sessionLookup?: SessionLookupSettings;
  /**
   * Take session tokens of an origin whose JWTs are accepted here and that has no `/token` to exchange one at. Such an
   * identity has none of the claims that the origin puts in its JWTs (#651): a function that keeps somebody out by one
   * lets them in with their session token. So they are refused unless this is set, by an app whose functions go by no such
   * claim. An origin with `/token`, or with no JWTs at all, needs nothing.
   */
  sessionsWithoutClaims?: boolean;
  /**
   * How many session tokens of one client address (IPv6: of one /64) the origin may refuse within a minute before no more of that address are
   * asked about until the minute is over: 429 with `Retry-After` (#674). Default 120; `false`: no limit. Counted by each isolate for itself, so
   * it is a brake and no guarantee. A token that the origin took within the last 10 minutes is asked about all the same.
   */
  refusedChecksPerMinute?: number | false;
  /** Env override for `sessionLookup.secretEnv` (tests). Default: `env` from `cloudflare:workers`. */
  env?: AuthEnv;
}

/** How long an origin's word on whether it has keys is used. While it has none, its `/token` that was not there is not asked. */
const JWKS_MS = 60_000;
/** After so long of nothing but 404s from `/token`, what was seen of it and of the origin's JWTs no longer counts. */
const GONE_MS = 15 * 60_000;
/** The life of an identity whose JWT says none, and the longest one of an identity that comes from no JWT. */
const NO_EXP_MS = 300_000;
/**
 * How long one check has, whatever it asks of the origin. Under the 10 s that a socket's renewal has (`attemptMs` in the
 * runtime's token-checks.ts): given up there, it would not hear what the origin says, and why it could not check.
 */
const CHECK_MS = 8_000;
/** How long an answer of the origin may be. */
const ORIGIN_BYTES = 1 << 20;

const REDIRECTS = new Set([301, 302, 303, 307, 308]);

/**
 * Where a redirect of `url` leads, when a credential may go there too: the same scheme, host and port, as for a slash at
 * the end. With what `url` asks. Null: no redirect, or one to another address.
 */
function sameOrigin(r: Response, url: string): string | null {
  const location = REDIRECTS.has(r.status) ? r.headers.get("location") : null;
  if (location === null) return null;
  const from = new URL(url);
  let to: URL;
  try {
    to = new URL(location, from);
  } catch {
    return null;
  }
  if (to.protocol !== from.protocol || to.host !== from.host || to.username || to.password) return null;
  for (const [k, v] of from.searchParams) to.searchParams.set(k, v);
  return to.href;
}

/** A body as JSON; undefined when it is none, or longer than `ORIGIN_BYTES`. */
async function jsonOf(r: Response): Promise<unknown> {
  const reader = r.body?.getReader();
  if (!reader) return undefined;
  const utf8 = new TextDecoder();
  let text = "";
  for (let n = 0; ; ) {
    const { done, value } = await reader.read();
    if (done) break;
    if ((n += value.byteLength) > ORIGIN_BYTES) {
      reader.cancel().catch(() => undefined);
      return undefined;
    }
    text += utf8.decode(value, { stream: true });
  }
  try {
    return JSON.parse(text + utf8.decode());
  } catch {
    return undefined;
  }
}

/**
 * SSO (`auth: { from: "<identity-project-url>" }`, PLAN §21), or the backend an app is moving from (L14): verify
 * JWTs issued by another project against its remote JWKS. An opaque session token is exchanged at the identity
 * project's `/token` for a JWT of now, whose claims are its identity's (#651), at each check; one without `/token` is
 * asked its `get-session` (`sessionsWithoutClaims`). Sensitive mode with a JWT asks `sessionLookup` whether the session
 * (`sid`) is alive, and fails closed without one (no remote session-by-id API).
 */
export function remoteAuth(sso: SsoSettings) {
  const doFetch = sso.fetch ?? ((input: RequestInfo, init?: RequestInit) => fetch(input, init));
  const base = sso.from.replace(/\/+$/, "") + authBasePath(sso.basePath);
  const issuer = sso.issuer === undefined ? new URL(sso.from).origin : sso.issuer;
  const sessions = sso.sessionLookup
    ? createSessionCheck(sso.sessionLookup, { fetch: doFetch as typeof fetch, env: () => sso.env ?? (workerEnv as unknown as AuthEnv) })
    : null;
  /** `work`, unless it is not over at `end`: then the check could not be made. */
  const inTime = async <T>(route: string, end: number, work: (signal: AbortSignal) => Promise<T>): Promise<T> => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Cleared after the answer: a timer left behind would keep a Durable Object from hibernating.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(authUnavailable(`${base}${route} gave no answer in time: a check has ${CHECK_MS} ms`));
        stop.abort();
      }, Math.max(0, end - Date.now()));
    });
    return Promise.race([late, work(stop.signal)]).finally(() => clearTimeout(timer));
  };
  /**
   * One question to the origin, the answer to a 200 read whole (`body` undefined: not JSON). With a credential, one redirect
   * is followed, to the same scheme, host and port. Any other is an answer: with a compatibility date before 2025-09-01
   * the credential would go along to another host.
   */
  const ask = (route: string, end: number, query = "", headers?: Record<string, string>): Promise<{ status: number; body: unknown }> =>
    inTime(route, end, async (signal) => {
      const url = `${base}${route}${query}`;
      const init: RequestInit = { signal, redirect: headers ? "manual" : "follow", ...(headers ? { headers } : {}) };
      const drop = (x: Response) => void x.body?.cancel().catch(() => undefined);
      let r = await doFetch(url, init);
      const next = headers ? sameOrigin(r, url) : null;
      if (next !== null) {
        drop(r);
        r = await doFetch(next, init);
      }
      if (r.status === 200) return { status: 200, body: await jsonOf(r) };
      drop(r);
      return { status: r.status, body: undefined };
    });
  const brake = sso.refusedChecksPerMinute === false ? null : new RefusedChecks(sso.refusedChecksPerMinute ?? REFUSED_PER_MINUTE);
  let limited = false;
  /** An answer that says nothing about the token: only a 401 and `null` do. */
  const unsaid = (route: string, status: number): Error => {
    if (status === 429 && !limited) {
      limited = true;
      console.error(`ember: ${base}${route} answers HTTP 429: its rate limit counts the checks of session tokens made here, all from a few addresses. Exempt ${route} there (README, "Worth knowing")`);
    }
    return authUnavailable(`${route.slice(1)} at ${base} answered HTTP ${status}${status >= 300 && status < 400 ? ", a redirect. One is followed, to the same scheme, host and port: set auth.from to the address that answers" : ""}`);
  };
  /**
   * `use`: whether the check counts as a use of the session, which may extend it. `n`: a cache in front of the origin that
   * goes by the URL alone never has one person's answer for another.
   */
  const question = (route: string, token: string, use: boolean, end: number) =>
    ask(route, end, `?disableCookieCache=true${use ? "" : "&disableRefresh=true"}&n=${crypto.randomUUID()}`, {
      authorization: `Bearer ${token}`,
      // An Ember origin that refreshes in the Worker then mints from the session as it is now, not from a grant.
      ...(route === "/token" ? { "x-ember-grant": "none" } : {}),
    });
  /**
   * A JWT from `/token` has verified here, and any JWT has: from then on a 404 there is a moment's (a deploy), until there was
   * nothing else for `GONE_MS`. Not on a refusal: anything on the way can answer a 401.
   */
  let served = false;
  let jwtSeen = false;
  /** The first 404 of `/token` since it last answered anything else. */
  let goneSince: number | null = null;
  const gone = () => goneSince !== null && Date.now() - goneSince >= GONE_MS;
  /** What `/jwks` last said: whether the origin has keys. */
  let jwts: { are: boolean; until: number } | null = null;
  /** The JWT that the origin mints for this session token now; "none": it has no such route; null: it refused the token. */
  const exchange = async (token: string, use: boolean, end: number): Promise<string | "none" | null> => {
    // Only once the origin said that it has no keys: one 404 alone may be a moment's.
    if (!served && !jwtSeen && jwts?.are === false && Date.now() < jwts.until) return "none";
    const r = await question("/token", token, use, end);
    if (r.status === 404 || r.status === 405) {
      goneSince ??= Date.now();
      if (gone()) served = jwtSeen = false;
      if (served) throw unsaid("/token", r.status);
      return "none";
    }
    goneSince = null;
    if (r.status === 401 || (r.status === 200 && r.body === null)) return null;
    if (r.status !== 200) throw unsaid("/token", r.status);
    const jwt = (r.body as { token?: unknown } | undefined)?.token;
    if (typeof jwt !== "string" || classifyToken(jwt) !== "jwt") throw authUnavailable(`token at ${base} answered no JWT`);
    return jwt;
  };
  /** What the origin's `get-session` says of this session token; null: no session. */
  const sessionOf = async (token: string, use: boolean, end: number): Promise<SessionInfo | null> => {
    const r = await question("/get-session", token, use, end);
    if (r.status === 401) return null;
    if (r.status !== 200) throw unsaid("/get-session", r.status);
    // A 200 the origin's get-session would not answer (not JSON, or neither null nor a session): could not check.
    if (r.body === undefined) throw authUnavailable(`get-session at ${base} answered a body that is not JSON`);
    if (r.body === null) return null;
    const info = toSessionInfo(r.body);
    if (!info) throw authUnavailable(`get-session at ${base} answered a malformed session`);
    return info;
  };
  const keysOf = async (end = Date.now() + CHECK_MS): Promise<JSONWebKeySet | null> => {
    const r = await ask("/jwks", end);
    if (r.status === 404 || r.status === 405) return null;
    if (r.status !== 200) throw unsaid("/jwks", r.status);
    if (!Array.isArray((r.body as { keys?: unknown } | null | undefined)?.keys)) throw authUnavailable(`jwks at ${base} answered no key set`);
    return r.body as JSONWebKeySet;
  };
  /** Whether JWTs of an origin without `/token` are accepted here: then a session token cannot stand for one. */
  const hasJwts = async (end: number): Promise<boolean> => {
    // The keys that were fetched once say nothing of an origin whose `/token` is gone for good: it may have dropped both.
    if (sso.jwks || (!gone() && verifier.jwks()?.keys.length)) return true;
    if (jwts && Date.now() < jwts.until) return jwts.are;
    const are = !!(await keysOf(end))?.keys.length;
    jwts = { are, until: Date.now() + JWKS_MS };
    return are;
  };
  const told = new Set<string>();
  const tell = (what: string, message: string) => {
    if (told.has(what)) return;
    told.add(what);
    console.error(message);
  };
  /** An origin without `/token`: whether its sessions are taken all the same. */
  const withoutToken = async (end: number): Promise<boolean> => {
    if (sso.sessionsWithoutClaims || !(await hasJwts(end))) return true;
    tell(
      "no-token",
      `ember: session tokens of ${sso.from} are refused: it issues JWTs, but ${base}/token does not exist (HTTP 404), so what claims a session's JWT has cannot be told. ` +
        "Serve that route, or send the JWT; or set auth.sessionsWithoutClaims in ember.json if no function goes by a claim that only the JWTs have",
    );
    if (jwtSeen) throw authUnavailable(`${base}/token does not exist (HTTP 404)`);
    return false;
  };
  /** Why the origin's own JWT does not verify here. */
  const notValid = (jwt: string): Error => {
    let iss: unknown;
    try {
      iss = decodeJwt(jwt).iss;
    } catch {
      iss = undefined;
    }
    const why =
      issuer !== null && iss !== issuer
        ? `its issuer is ${JSON.stringify(iss) ?? "missing"}, and ${JSON.stringify(issuer)} is expected: set auth.issuer in ember.json (remoteAuth({ issuer })) to the origin's own`
        : `no key of ${base}/jwks verifies it, or it is not valid now (a clock that is off)`;
    tell("not-valid", `ember: session tokens of ${sso.from} cannot be checked: the JWT that ${base}/token gives is not valid here: ${why}`);
    return authUnavailable(`the JWT that ${base}/token gave is not valid here: ${why}`);
  };
  const verifier: Verifier = createVerifier({
    issuer,
    audience: null,
    jwks: {
      static: sso.jwks ?? null,
      fetch: async () => {
        const keys = await keysOf();
        if (!keys) throw new Error(`auth: ${base}/jwks does not exist (HTTP 404)`);
        return keys;
      },
      // (What an Ember origin answers. How old another one's answer may be is not known here.)
      copyMs: JWKS_COPY_MS,
    },
    cookie: null,
    lookupBySessionId: false,
    lookup: async (q, { sensitive, refused, waitUntil }) => {
      if (!("token" in q)) return null;
      const asked = Date.now();
      const end = asked + CHECK_MS;
      const use = q.renewal?.used ?? true;
      const [jwt, atOnce] = await Promise.all([exchange(q.token, use, end), sensitive ? sessionOf(q.token, use, end) : undefined]);
      if (atOnce === null) return refused?.(), null;
      if (jwt === "none" && !(await withoutToken(end))) return refused?.(), null;
      // Better Auth's `/token` says 401 too when it cannot read its sessions: `get-session` tells the two apart.
      const live = atOnce ?? (jwt === null || jwt === "none" ? await sessionOf(q.token, use, end) : undefined);
      if (live === null) return refused?.(), null;
      if (jwt === null) throw authUnavailable(`token at ${base} refused a session that its get-session has`);
      /**
       * The session is the one that is meant: the socket's, and the one that `get-session` spoke of. A JWT without `sid` is not
       * compared, and no user ever is: a `sub` may be another name of theirs (Better Auth's `jwt.getSubject`). The two are then
       * trusted as what they are, two answers of one origin to one token.
       */
      const isIt = (sid: string | undefined) => {
        if (sid === undefined) return;
        if (live && live.sessionId !== sid) throw authUnavailable(`token and get-session at ${base} answered about two sessions`);
        if (q.renewal?.sid !== undefined && q.renewal.sid !== sid) throw authUnavailable(`${base} answered about another session than the socket's`);
      };
      if (jwt === "none") {
        isIt(live!.sessionId);
        return { ...live!, expiresAt: Math.min(live!.expiresAt, asked + NO_EXP_MS) };
      }
      const v = await inTime("/jwks", end, () => verifier.verify(jwt, { sensitive: false, ...(waitUntil ? { waitUntil } : {}) }));
      if (!v) throw notValid(jwt);
      served = true;
      const { sid, ...claims } = v.claims ?? {};
      const id = typeof sid === "string" && sid ? sid : undefined;
      isIt(id);
      return { userId: v.subject, sessionId: id ?? "", expiresAt: v.exp === undefined ? asked + NO_EXP_MS : v.exp * 1000, claims };
    },
    ...(sessions ? { sessionCheck: sessions.check } : {}),
    ...(sso.sensitive !== undefined ? { sensitive: sso.sensitive } : {}),
  });
  const verifyDetailed = async (token: string, o?: VerifyOptions): Promise<VerifyResult | null> => {
    // (A JWT is checked here, with no question to the origin. A renewal is the shard's own, for a token that was good.)
    const from = brake && !o?.renewal && classifyToken(token) === "session-token" ? countedAddress(o?.client) : null;
    if (from) brake!.admit(from, token);
    const r = await verifier.verifyDetailed(token, from ? { ...o, refused: () => brake!.refused(from, token) } : o);
    if (r?.via === "jwt") jwtSeen = true;
    else if (r && brake) brake.valid(token);
    return r;
  };
  const verify = async (token: string, o?: VerifyOptions) => (await verifyDetailed(token, o))?.identity ?? null;
  return {
    verify,
    verifySensitive: (token: string, o?: Omit<VerifyOptions, "sensitive">) => verify(token, { ...o, sensitive: true }),
    verifyDetailed,
    /** `EmberAuthHook.renews`: a session token's identity ends with the JWT it was exchanged for, not with the session. */
    renews: () => true,
    verifier: () => verifier,
    // No `tokenTtl`: how long the origin's JWTs live is the origin's to know. A shard remembers a revocation for 10 minutes, or for the call's `forMs`.
    /** Where users, sessions and keys live (`EmberAuthHook.remote`): the dashboard says so instead of an error. */
    remote: { from: sso.from },
    /** Session lookup counters (tests, diagnostics); null without `sessionLookup`. */
    sessionLookupStats: () => sessions?.stats() ?? null,
  };
}

export { createSessionCheck, DEFAULT_SESSION_LOOKUP_TIMEOUT_MS } from "./remote-session.ts";
export type { SessionLookupClaims, SessionLookupFn, SessionLookupSettings } from "./remote-session.ts";
export { classifyToken } from "./verify-core.ts";
export type { AuthVia, Verifier, VerifyOptions, VerifyResult } from "./verify-core.ts";
export type { Identity } from "./types.ts";
