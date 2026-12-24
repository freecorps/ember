/**
 * `@freecorps/ember-auth/remote`: `remoteAuth` alone, for a Worker whose users live in another project (SSO, `auth:
 * { from }`, PLAN §21) or in the backend an app is moving from (L14). Imports `jose`, the session lookup and the
 * verifier core: no Better Auth (that is ~750 KiB the SSO Worker does not bundle nor evaluate at cold start).
 * `@freecorps/ember-auth/worker` re-exports the same `remoteAuth`.
 */
import { env as workerEnv } from "cloudflare:workers";
import type { JSONWebKeySet } from "jose";
import type { AuthEnv } from "./define.ts";
import { createSessionCheck, type SessionLookupSettings } from "./remote-session.ts";
import { authBasePath } from "./types.ts";
import { authUnavailable, classifyToken, createVerifier, toSessionInfo, type SessionInfo, type Verifier, type VerifyOptions } from "./verify-core.ts";

export interface SsoSettings {
  /** URL of the identity project (its Worker serves `<from>/api/auth/jwks`). */
  from: string;
  basePath?: string;
  /** Expected issuer. Default: origin of `from`. `null` skips the check. */
  issuer?: string | null;
  jwks?: JSONWebKeySet;
  sensitive?: boolean;
  fetch?: typeof fetch;
  /**
   * Session check at the origin for `sensitive` calls with a JWT (PLAN §22 L14): without it a sensitive check of a
   * JWT fails closed (there is no session-by-id endpoint to ask). `{ url, secretEnv? }` POSTs a signed `{ sid, sub }`
   * to the origin (`@freecorps/ember-auth/session-lookup` has its side); a function is a custom integration. The answer
   * is about the session alone: the function runs with the claims that the JWT was minted with, up to its lifetime old. A
   * session token is exchanged for a new JWT at each check instead, `sensitive` or not, so its claims are those of now.
   */
  sessionLookup?: SessionLookupSettings;
  /**
   * Take session tokens of an origin whose JWTs are accepted here and that has no `/token` to exchange one at. Such an
   * identity has none of the claims that the origin puts in its JWTs (#651): a function that keeps somebody out by one
   * lets them in with their session token. So they are refused unless this is set, by an app whose functions go by no such
   * claim. An origin with `/token`, or with no JWTs at all, needs nothing.
   */
  sessionsWithoutClaims?: boolean;
  /** Env override for `sessionLookup.secretEnv` (tests). Default: `env` from `cloudflare:workers`. */
  env?: AuthEnv;
}

/** How long an origin without `/token` is taken to have the same JWKS as when it was last asked (none, or some). */
const NO_TOKEN_ROUTE_MS = 60_000;
/** The life of an identity whose JWT says none. */
const NO_EXP_MS = 300_000;
/** How long the origin has for one answer about a session token. */
const ORIGIN_MS = 10_000;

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
  /** One question to the origin, the answer read whole (`body` undefined: not JSON). Not there in `ORIGIN_MS`: could not check. */
  const ask = async (path: string, token?: string): Promise<{ status: number; ok: boolean; body: unknown }> => {
    const stop = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    // Cleared after the answer: a timer left behind would keep a Durable Object from hibernating.
    const late = new Promise<never>((_, reject) => {
      timer = setTimeout(() => {
        reject(authUnavailable(`${base}${path} gave no answer within ${ORIGIN_MS} ms`));
        stop.abort();
      }, ORIGIN_MS);
    });
    const answer = async () => {
      const r = await doFetch(`${base}${path}`, { signal: stop.signal, ...(token === undefined ? {} : { headers: { authorization: `Bearer ${token}` } }) });
      return { status: r.status, ok: r.ok, body: r.ok ? ((await r.json().catch(() => undefined)) as unknown) : undefined };
    };
    return Promise.race([late, answer()]).finally(() => clearTimeout(timer));
  };
  /** The JWT that the origin mints for this session token now; "none": it has no such route; null: no session. */
  const exchange = async (token: string): Promise<string | "none" | null> => {
    const r = await ask("/token", token);
    if (r.status === 404 || r.status === 405) return "none";
    // As for `get-session`: its own trouble says nothing about the token, a refusal does.
    if (r.status >= 500 || r.status === 429) throw authUnavailable(`token at ${base} answered HTTP ${r.status}`);
    if (!r.ok) return null;
    if (r.body === null) return null;
    const jwt = (r.body as { token?: unknown } | undefined)?.token;
    if (typeof jwt !== "string" || classifyToken(jwt) !== "jwt") throw authUnavailable(`token at ${base} answered no JWT`);
    return jwt;
  };
  /** What the origin's `get-session` says of this session token; null: no session. */
  const sessionOf = async (token: string): Promise<SessionInfo | null> => {
    const r = await ask("/get-session?disableCookieCache=true", token);
    // The origin out of reach (5xx, 429): could not check (#424), never "no session". Any other refusal: no session.
    if (r.status >= 500 || r.status === 429) throw authUnavailable(`get-session at ${base} answered HTTP ${r.status}`);
    if (!r.ok) return null;
    // A 200 the origin's get-session would not answer (not JSON, or neither null nor a session): could not check.
    if (r.body === undefined) throw authUnavailable(`get-session at ${base} answered a body that is not JSON`);
    if (r.body === null) return null;
    const info = toSessionInfo(r.body);
    if (!info) throw authUnavailable(`get-session at ${base} answered a malformed session`);
    return info;
  };
  /** Whether JWTs of an origin without `/token` are accepted here: then a session token cannot stand for one. */
  let jwts: { are: boolean; until: number } | null = null;
  const hasJwts = async (): Promise<boolean> => {
    if (sso.jwks) return true;
    if (jwts && Date.now() < jwts.until) return jwts.are;
    const r = await ask("/jwks");
    if (!r.ok && r.status !== 404 && r.status !== 405) throw authUnavailable(`jwks at ${base} answered HTTP ${r.status}`);
    const keys = r.ok ? (r.body as { keys?: unknown } | null | undefined)?.keys : [];
    if (!Array.isArray(keys)) throw authUnavailable(`jwks at ${base} answered no key set`);
    jwts = { are: keys.length > 0, until: Date.now() + NO_TOKEN_ROUTE_MS };
    return jwts.are;
  };
  let told = false;
  /** An origin without `/token`: whether its sessions are taken all the same. */
  const withoutToken = async (): Promise<boolean> => {
    if (sso.sessionsWithoutClaims || !(await hasJwts())) return true;
    if (!told) {
      told = true;
      console.error(
        `ember: session tokens of ${sso.from} are refused: it issues JWTs, but ${base}/token does not exist (HTTP 404), so what claims a session's JWT has cannot be told. ` +
          "Serve that route, or send the JWT; or set auth.sessionsWithoutClaims in ember.json if no function goes by a claim that only the JWTs have",
      );
    }
    return false;
  };
  const verifier: Verifier = createVerifier({
    issuer,
    audience: null,
    jwks: {
      static: sso.jwks ?? null,
      fetch: async () => {
        const r = await doFetch(`${base}/jwks`);
        if (!r.ok) throw new Error(`auth: JWKS fetch from ${base}/jwks failed (${r.status})`);
        return (await r.json()) as JSONWebKeySet;
      },
    },
    cookie: null,
    lookupBySessionId: false,
    lookup: async (q, { sensitive }) => {
      if (!("token" in q)) return null;
      const asked = Date.now();
      // An Ember origin in refresh mode "worker" answers `/token` up to `feedMaxAge` after a revocation, but not this.
      const [jwt, live] = await Promise.all([exchange(q.token), sensitive ? sessionOf(q.token) : undefined]);
      if (jwt === null || live === null) return null;
      if (jwt === "none") return (await withoutToken()) ? (live ?? sessionOf(q.token)) : null;
      const v = await verifier.verify(jwt, { sensitive: false });
      // Its issuer or its keys are not the ones configured here: the origin's own JWTs would be refused as well.
      if (!v) throw authUnavailable(`the JWT that ${base}/token gave is not valid here (issuer ${String(issuer)}, keys of ${base}/jwks)`);
      const { sid, ...claims } = v.claims ?? {};
      return { userId: v.subject, sessionId: typeof sid === "string" ? sid : "", expiresAt: v.exp === undefined ? asked + NO_EXP_MS : v.exp * 1000, claims };
    },
    ...(sessions ? { sessionCheck: sessions.check } : {}),
    ...(sso.sensitive !== undefined ? { sensitive: sso.sensitive } : {}),
  });
  return {
    verify: (token: string, o?: VerifyOptions) => verifier.verify(token, o),
    verifySensitive: (token: string, o?: Omit<VerifyOptions, "sensitive">) => verifier.verify(token, { ...o, sensitive: true }),
    verifyDetailed: (token: string, o?: VerifyOptions) => verifier.verifyDetailed(token, o),
    /** `EmberAuthHook.renews`: a session token's identity ends with the JWT it was exchanged for, not with the session. */
    renews: () => true,
    verifier: () => verifier,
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
