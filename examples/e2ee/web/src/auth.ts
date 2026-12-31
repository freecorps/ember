// A small Better Auth client for the browser (no React, no DOM types: the tests run it too).
//
// Ember's Auth Durable Object always runs Better Auth's `bearer()` and `jwt()` plugins, so:
//   1. sign-up / sign-in answer with the session token in the `set-auth-token` header; we keep it in `storage`;
//   2. calls to /api/auth/* send it as `Authorization: Bearer <session token>`;
//   3. GET /api/auth/token swaps it for a short JWT (5 minutes), which is what `EmberClient` sends to the Worker.
// A 401 from /token means the session ended (signed out elsewhere, expired): we forget it. Any other failure throws.
//
// With Worker refresh (auth-refresh.md §2.4, §5.1), /token and /get-session also answer a grant in `set-auth-grant`:
// we keep it in `storage` beside the session token and send it back on /token and /get-session as `x-ember-grant`, so
// the Worker answers both without the Auth DO, a reload included (get-session-worker.md G9). An empty
// `set-auth-grant` (our own write: /update-user, /organization/set-active...) drops the grant and the cached JWT, a
// /token answer sent before it is discarded, and the next one sends `x-ember-grant: none` (the Auth DO mints it, whatever
// the Worker has). So does `fetchToken({ fresh: true })`, which `EmberClient` asks after a `revoked` refusal and which
// skips the cache, once a grant was received.

import { rateLimited } from "@freecorps/ember-client";

type Storage = { getItem(key: string): string | null; setItem(key: string, value: string): void; removeItem(key: string): void };

export type AuthOptions = {
  /** Where the Worker is (the page's own origin; Vite proxies /api in development). */
  baseUrl: string;
  storage: Storage;
  fetch?: typeof fetch;
  /** Browsers send their own `Origin` header; only a non-browser caller (the tests) needs to set one. */
  origin?: string;
};

const KEY = "ember.session";
/** The grant, beside the session token: not a credential (the Worker refuses it without the token). */
const GRANT_KEY = "ember.grant";
const REFRESH_MARGIN_MS = 30_000;

export function createAuth(opts: AuthOptions) {
  const doFetch = opts.fetch ?? globalThis.fetch.bind(globalThis);
  const listeners = new Set<() => void>();
  let session = opts.storage.getItem(KEY);
  let jwt: { token: string; expiresAt: number } | null = null;
  let grant: string | null = session ? opts.storage.getItem(GRANT_KEY) : null;
  /** A grant came from this server once (a stored one counts): only then does `fresh` send `none`. */
  let grantSeen = grant !== null;
  /** Bumped by every reset (an empty `set-auth-grant`). */
  let resets = 0;
  /**
   * From a reset until an answer to a request sent after it, /token and /get-session send `none`: a grant from before our
   * write may be in the Worker's cache, put there by the answer of a /token that was on its way.
   */
  let afterReset = false;
  /** `/token` calls numbered as sent, and the number of the one whose JWT is cached (an older one never replaces it). */
  let mints = 0;
  let cached = 0;

  const keep = (g: string | null) => {
    grant = g;
    if (g) opts.storage.setItem(GRANT_KEY, g);
    else opts.storage.removeItem(GRANT_KEY);
  };

  const set = (token: string | null) => {
    const changed = token !== session;
    session = token;
    jwt = null;
    if (changed) {
      keep(null); // a grant belongs to its session
      afterReset = false;
    }
    if (token) opts.storage.setItem(KEY, token);
    else opts.storage.removeItem(KEY);
    if (changed) for (const l of [...listeners]) l();
  };

  async function call(path: string, body?: unknown, grantHeader: string | null = path === "/get-session" && body === undefined ? (afterReset ? "none" : grant) : null) {
    const sent = { session, resets };
    const res = await doFetch(`${opts.baseUrl}/api/auth${path}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        ...(body === undefined ? {} : { "content-type": "application/json" }),
        ...(session ? { authorization: `Bearer ${session}` } : {}),
        ...(opts.origin ? { origin: opts.origin } : {}),
        ...(grantHeader ? { "x-ember-grant": grantHeader } : {}),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const data = (await res.json().catch(() => null)) as { message?: string; token?: string; user?: { id: string } } | null;
    const g = res.headers.get("set-auth-grant");
    if (g === "" && sent.session === session) {
      resets++;
      afterReset = true;
      keep(null);
      jwt = null;
    } else if (g && res.ok && (path === "/token" || path === "/get-session") && sent.session === session && sent.resets === resets) {
      keep(g);
      grantSeen = true;
    } else if (g === null && res.ok && (path === "/token" || path === "/get-session") && sent.session === session && sent.resets === resets) {
      keep(null); // a /token or /get-session that issued none: the held grant is not the latest
    }
    if (g !== "" && res.ok && (path === "/token" || path === "/get-session") && sent.session === session && sent.resets === resets) afterReset = false;
    // Better Auth's rate limiter. `EmberClient` waits as long as it says before it asks `fetchToken` again.
    if (res.status === 429) throw rateLimited(res, data?.message);
    if (!res.ok) throw Object.assign(new Error(data?.message ?? `Request failed (${res.status})`), { status: res.status });
    return { data, token: res.headers.get("set-auth-token") };
  }

  const enter = async (path: string, body: object) => {
    const { token } = await call(path, body);
    if (token) set(token); // no token: the account needs email verification first
  };

  return {
    /** Signed in = we hold a session token (the server may still have ended it: `fetchToken` finds out). */
    get signedIn() {
      return session !== null;
    },
    /** For `useSyncExternalStore`, and for telling `EmberClient` to re-authenticate. */
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    /** Any other Better Auth endpoint (organizations: `/organization/create`, `/organization/invite-member`...). */
    request: async <T = unknown>(path: string, body?: unknown): Promise<T> => (await call(path, body)).data as T,
    signUp: (input: { email: string; password: string; name: string }) => enter("/sign-up/email", input),
    signIn: (input: { email: string; password: string }) => enter("/sign-in/email", input),
    async signOut() {
      if (session) await call("/sign-out", {}).catch(() => undefined);
      set(null);
    },
    /**
     * The token source for `new EmberClient({ auth })`: a fresh JWT, or null when signed out (no session, or the
     * server answered 401: the session ended). Any other failure (network, 429, 5xx) throws: the client keeps the token it
     * has and tries again, and the identity does not change (null would read as a sign-out and lock the E2EE keys).
     */
    async fetchToken(o?: { fresh?: boolean }): Promise<string | null> {
      if (!session) return null;
      if (!o?.fresh && jwt && jwt.expiresAt - REFRESH_MARGIN_MS > Date.now()) return jwt.token;
      const used = session;
      try {
        for (let tries = 0; ; tries++) {
          const before = resets;
          const mine = ++mints;
          const { data } = await call("/token", undefined, afterReset || (o?.fresh && grantSeen) ? "none" : o?.fresh ? null : grant);
          const token = data?.token;
          if (!token) return null;
          // A reset arrived while it was in flight: its claims may predate our write, so it is minted again; past the
          // budget it is answered but never cached (the next call mints).
          if (before !== resets) {
            if (tries < 3) continue;
            return token;
          }
          const exp = (JSON.parse(atob(token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))) as { exp: number }).exp;
          if (used !== session) return token;
          // A fresh mint sent later already answered: its JWT stays, and is the answer.
          if (mine < cached && jwt) return jwt.token;
          cached = mine;
          jwt = { token, expiresAt: exp * 1000 };
          return token;
        }
      } catch (e) {
        if ((e as { status?: number }).status !== 401) throw e;
        if (used === session) set(null);
        return null;
      }
    },
  };
}

export type Auth = ReturnType<typeof createAuth>;
