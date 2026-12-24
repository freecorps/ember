/**
 * The browser's side of a Better Auth session for Ember: who is signed in, from Better Auth's own React client, and the
 * tokens that Ember's clients send. A page rendered on a server hands over its token, and the browser goes on with it.
 * README, "TanStack Start".
 */
import { createElement, Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";

/** What is used of a Better Auth client (`createAuthClient` of `better-auth/react`). */
export interface BetterAuthReactClient {
  useSession(): { data: { session?: object | null; user?: object | null } | null | undefined; isPending: boolean };
  $fetch(path: string, options?: { method?: "GET"; query?: Record<string, unknown>; throw?: false }): Promise<{ data?: unknown; error?: unknown }>;
}

export interface BetterAuthToken {
  /** Not known yet whether someone is signed in. */
  isLoading: boolean;
  isAuthenticated: boolean;
  /**
   * The session's token; null when the session has ended. Rejects when the server could not say (no network, a 5xx).
   * Another function for each session, and when what the token says changes (another active organization).
   */
  fetchToken(options?: { fresh?: boolean }): Promise<string | null>;
}

/** A token this close to its end is not given any more. */
const MARGIN_MS = 30_000;

function claimsOf(token: string): { sid?: unknown; exp?: unknown } {
  try {
    return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as object;
  } catch {
    return {};
  }
}
const lasts = (token: string) => Number(claimsOf(token).exp) * 1000 - MARGIN_MS > Date.now();

/** What a token is made of, without the times that every use of the session moves. */
const TIMES = new Set(["createdAt", "updatedAt", "expiresAt", "token"]);
const madeOf = (data: object) => JSON.stringify(data, (key, value: unknown) => (TIMES.has(key) ? undefined : value));

/** Auth clients whose page's token was taken: a provider mounted later does not start from it again. */
const started = new WeakSet<object>();

/** `initialToken`: what `getToken()` gave the page on the server. Read once, by the first component that uses it. */
export function useBetterAuthToken(authClient: BetterAuthReactClient, initialToken?: string | null): BetterAuthToken {
  const { data, isPending } = authClient.useSession();
  const [first, setFirst] = useState(() => (initialToken && !started.has(authClient) ? { token: initialToken, sid: claimsOf(initialToken).sid } : undefined));
  useEffect(() => void started.add(authClient), [authClient]);

  const session = data?.session as { id?: unknown } | null | undefined;
  const waits = isPending && !session;
  // The page's token stands for the session until the first answer about it, and never again: after a sign-out, Better
  // Auth is as pending as at the start whenever it asks (the window has the focus again).
  if (first && !waits) setFirst(undefined);
  const isAuthenticated = session ? true : waits && first !== undefined;
  const sid = session ? session.id : isAuthenticated ? first!.sid : undefined;
  const made = session ? madeOf(data!) : undefined;
  const [now, setNow] = useState({ sid, made, turn: 0 });
  if (made !== undefined && now.made !== made) {
    // The session that the page's token is of, loaded: nothing new.
    const same = now.sid === sid && now.made === undefined;
    setNow({ sid, made, turn: same ? now.turn : now.turn + 1 });
  }

  const held = useRef(first && { turn: 0, call: 0, token: first.token });
  const calls = useRef(0);
  const asked = useRef<{ turn: number; fresh: boolean; token: Promise<string | null> } | undefined>(undefined);
  const fetchToken = useCallback(
    async ({ fresh = false }: { fresh?: boolean } = {}): Promise<string | null> => {
      const mine = now.turn;
      if (!fresh && held.current?.turn === mine && lasts(held.current.token)) return held.current.token;
      if (asked.current?.turn === mine && (asked.current.fresh || !fresh)) return asked.current.token;
      const call = ++calls.current;
      // (`disableCookieCache`: made now, from the session as it is; Ember's Worker answers no such call by itself.)
      const token = authClient.$fetch("/token", { method: "GET", throw: false, ...(fresh && { query: { disableCookieCache: true } }) }).then(({ data, error }) => {
        const got = (data as { token?: unknown } | null | undefined)?.token;
        if (typeof got === "string") {
          // (Not over the answer of a later call.)
          if (!held.current || held.current.call < call) held.current = { turn: mine, call, token: got };
          return got;
        }
        const status = (error as { status?: unknown } | null | undefined)?.status;
        if (status === 401) return null;
        throw new Error(`auth: /token ${status ? `answered ${String(status)}` : "gave no token"}`);
      });
      const ask = { turn: mine, fresh, token };
      asked.current = ask;
      try {
        return await token;
      } finally {
        if (asked.current === ask) asked.current = undefined;
      }
    },
    [authClient, now.turn],
  );
  return { isLoading: waits && !isAuthenticated, isAuthenticated, fetchToken };
}

/** What is used of an `EmberClient`. */
interface TokenClient {
  setAuth(fetcher: (options?: { fresh?: boolean }) => Promise<string | null>): void;
  clearAuth(): void;
}
/** The token source each client has from a provider. One given twice is another user to the client, and empties it. */
const given = new WeakMap<object, unknown>();

export interface EmberAuthProviderProps {
  client: TokenClient;
  authClient: BetterAuthReactClient;
  /** What `getToken()` gave the page on the server. */
  initialToken?: string | null | undefined;
  children?: ReactNode;
}

/** Below `EmberProvider`, around the app: `client` calls Ember as whoever is signed in to `authClient`. */
export function EmberAuthProvider({ client, authClient, initialToken, children }: EmberAuthProviderProps): ReactNode {
  const { isLoading, isAuthenticated, fetchToken } = useBetterAuthToken(authClient, initialToken);
  // Effects run in order: the client has the token before the children subscribe.
  return createElement(Fragment, null, createElement(Token, { client, source: isLoading ? undefined : isAuthenticated ? fetchToken : null }), children);
}

function Token({ client, source }: { client: TokenClient; source: BetterAuthToken["fetchToken"] | null | undefined }) {
  useEffect(() => {
    if (source === undefined || (given.get(client) ?? null) === source) return;
    given.set(client, source);
    if (source) client.setAuth(source);
    else client.clearAuth();
  }, [client, source]);
  return null;
}
