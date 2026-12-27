/**
 * The browser's side of a Better Auth session for Ember: who is signed in, from Better Auth's own React client, and the
 * tokens that Ember's clients send. A page rendered on a server hands over its token, and the browser goes on with it.
 * README, "TanStack Start".
 */
import { createElement, Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { tokenEnd } from "@freecorps/ember-values/token-end";

/** What is used of a Better Auth client (`createAuthClient` of `better-auth/react`). */
export interface BetterAuthReactClient {
  useSession(): { data: { session?: object | null; user?: object | null } | null | undefined; isPending: boolean; isRefetching?: boolean; error?: unknown };
  $fetch(path: string, options?: { method?: "GET"; query?: Record<string, unknown>; throw?: false; redirect?: "manual" }): Promise<{ data?: unknown; error?: unknown }>;
  /** Better Auth's own: `$sessionSignal` changes when a call of this client (a sign-out, a sign-in) touched the session. */
  $store?: { notify(signal: string): void; atoms: Record<string, unknown> };
}

export interface BetterAuthToken {
  /** Not known yet whether someone is signed in. */
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Whose the token is: the same while the session is, also when `fetchToken` changes. */
  sessionId: string | undefined;
  /**
   * The session's token; null when the session has ended. Rejects when the server could not say (no network, a 5xx).
   * Another function for each session, and when what the token says changes (another active organization).
   */
  fetchToken(options?: { fresh?: boolean }): Promise<string | null>;
}

/** A token this close to its end is not given any more. */
const MARGIN_MS = 30_000;

function claimsOf(token: string): { sid?: unknown; exp?: unknown; iat?: unknown } {
  try {
    return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as object;
  } catch {
    return {};
  }
}
const statusOf = (error: unknown) => (error as { status?: unknown } | null | undefined)?.status;
/** A token as it is held: `end` is when it ends on this device's clock, which may be wrong (`tokenEnd`, #819). */
interface Held {
  turn: number;
  call: number;
  token: string;
  end: number | null;
}
const endOf = (token: string, last?: Held | undefined) => tokenEnd(claimsOf(token), MARGIN_MS, last && { token: claimsOf(last.token), end: last.end });
/** The page's token may be from a while ago: with a clock that is not what its times say, nobody knows how much of it is left. */
const ofPage = (token: string): Held | undefined => {
  const end = endOf(token);
  return end === Number(claimsOf(token).exp) * 1000 ? { turn: 0, call: 0, token, end } : undefined;
};

/** What a token is made of, without the times that every use of the session moves. */
const TIMES = new Set(["createdAt", "updatedAt", "expiresAt", "token"]);
const madeOf = (data: object) => JSON.stringify(data, (key, value: unknown) => (TIMES.has(key) ? undefined : value));

/** Auth clients whose page's token was taken: a provider mounted later does not start from it again. */
const started = new WeakSet<object>();

/** `initialToken`: what `getToken()` gave the page on the server. Read once, by the first component that uses it. */
export function useBetterAuthToken(authClient: BetterAuthReactClient, initialToken?: string | null): BetterAuthToken {
  const { data, isPending, isRefetching, error } = authClient.useSession();
  const [first, setFirst] = useState(() => (initialToken && !started.has(authClient) ? { held: ofPage(initialToken), sid: claimsOf(initialToken).sid } : undefined));
  useEffect(() => void started.add(authClient), [authClient]);

  const session = data?.session as { id?: unknown } | null | undefined;
  // The page's token stands for the session until it is known who is signed in, and never again: after a sign-out, Better
  // Auth is as pending as at the start whenever it asks (the window has the focus again). A 5xx or no network says nothing.
  const known = !!session || (!isPending && (!error || statusOf(error) === 401));
  if (first && known) setFirst(undefined);
  // Nor after a sign-out of this page, whose next answer may never come. (A signal before the first answer that is no
  // sign-out clears the client too, and sets it again for the same user when the answer comes.)
  const doubt = useRef(false);
  useEffect(() => {
    const signal = authClient.$store?.atoms.$sessionSignal as { listen(listener: () => void): () => void } | undefined;
    return signal?.listen(() => {
      doubt.current = true;
      setFirst(undefined);
    });
  }, [authClient]);
  const isAuthenticated = !!session || (first !== undefined && !known);
  const sid = session ? session.id : isAuthenticated ? first!.sid : undefined;
  const made = session ? madeOf(data!) : undefined;
  const [now, setNow] = useState({ sid, made, turn: 0 });
  if (made !== undefined && now.made !== made) {
    // The session that the page's token is of, loaded: nothing new.
    const same = now.sid === sid && now.made === undefined;
    setNow({ sid, made, turn: same ? now.turn : now.turn + 1 });
  }

  // The question after a signal ended without an answer, and Better Auth keeps the session it had: `/token` says whether
  // there still is one.
  useEffect(() => {
    if (!doubt.current || isRefetching) return;
    doubt.current = false;
    if (session && error && statusOf(error) !== 401) setNow((n) => ({ ...n, turn: n.turn + 1 }));
  }, [data, error, isRefetching]);

  const held = useRef(first?.held);
  const calls = useRef(0);
  const asked = useRef<{ turn: number; fresh: boolean; token: Promise<string | null> } | undefined>(undefined);
  const fetchToken = useCallback(
    async ({ fresh = false }: { fresh?: boolean } = {}): Promise<string | null> => {
      const mine = now.turn;
      const ours = (token: string) => {
        const { sid } = claimsOf(token);
        return sid === undefined || now.sid === undefined || sid === now.sid;
      };
      const kept = held.current;
      if (!fresh && kept?.turn === mine && ours(kept.token) && kept.end !== null && kept.end - MARGIN_MS > Date.now()) return kept.token;
      if (asked.current?.turn === mine && (asked.current.fresh || !fresh)) return asked.current.token;
      const call = ++calls.current;
      // (`disableCookieCache`: made now, from the session as it is; Ember's Worker answers no such call by itself.)
      const token = authClient.$fetch("/token", { method: "GET", throw: false, redirect: "manual", ...(fresh && { query: { disableCookieCache: true } }) }).then(({ data, error }) => {
        const got = (data as { token?: unknown } | null | undefined)?.token;
        if (typeof got === "string") {
          if (!ours(got)) {
            // Another session is in the cookie by now (a sign-in in another tab): Better Auth asks which.
            // (No doubt of ours: `/token` has just answered, and would be asked in a circle.)
            const before = doubt.current;
            authClient.$store?.notify("$sessionSignal");
            doubt.current = before;
            throw new Error("auth: /token answered for another session");
          }
          // (Not over the answer of a later call.)
          if (!held.current || held.current.call < call) held.current = { turn: mine, call, token: got, end: endOf(got, held.current) };
          return got;
        }
        const status = statusOf(error);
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
    [authClient, now.turn, now.sid],
  );
  // (`now.sid`, not `sid`: in the pass that React drops for `setNow`, `fetchToken` is still the last session's.)
  return { isLoading: isPending && !isAuthenticated, isAuthenticated, sessionId: isAuthenticated && typeof now.sid === "string" ? now.sid : undefined, fetchToken };
}

/** What is used of an `EmberClient`. */
interface TokenClient {
  setAuth(fetcher: (options?: { fresh?: boolean }) => Promise<string | null>): void;
  clearAuth(): void;
}
type Source = BetterAuthToken["fetchToken"];

/** How long a question for a token waits for Better Auth to say who is signed in. The client asks again after that. */
const WAIT_MS = 10_000;

/** A source for the time until it is known who is signed in: whoever asks waits for that, and it goes on as `answer`. */
function waiting() {
  let to: Source | null | undefined;
  const asked = new Set<() => void>();
  const source: Source = async (options) => {
    if (to === undefined) {
      await new Promise<void>((resolve, reject) => {
        const go = () => (clearTimeout(timer), resolve());
        const timer = setTimeout(() => (asked.delete(go), reject(new Error("auth: Better Auth has not said yet who is signed in"))), WAIT_MS);
        asked.add(go);
      });
    }
    return to ? to(options) : null;
  };
  return { source, answer: (is: Source | null) => ((to = is), asked.forEach((go) => go()), asked.clear()) };
}

/** The token source each client has from a provider. One given twice is another user to the client, and empties it. */
const given = new WeakMap<object, Source | null | undefined | ReturnType<typeof waiting>>();

export interface EmberAuthProviderProps {
  client: TokenClient;
  authClient: BetterAuthReactClient;
  /**
   * What `getToken()` gave the page on the server; null: nobody was signed in. Without it, what the app calls waits until
   * Better Auth has said who is signed in.
   */
  initialToken?: string | null | undefined;
  children?: ReactNode;
}

/** Below `EmberProvider`, around the app: `client` calls Ember as whoever is signed in to `authClient`. */
export function EmberAuthProvider({ client, authClient, initialToken, children }: EmberAuthProviderProps): ReactNode {
  const { isLoading, isAuthenticated, fetchToken } = useBetterAuthToken(authClient, initialToken);
  // Effects run in order: the client has the token before the children subscribe.
  return createElement(Fragment, null, createElement(Token, { client, source: isLoading ? undefined : isAuthenticated ? fetchToken : null, wait: initialToken === undefined }), children);
}

function Token({ client, source, wait }: { client: TokenClient; source: Source | null | undefined; wait: boolean }) {
  useEffect(() => {
    const before = given.get(client);
    if (source === undefined && wait && !given.has(client)) {
      const w = waiting();
      given.set(client, w);
      return client.setAuth(w.source);
    }
    if (before && "answer" in before) {
      if (source === undefined) return;
      // The same source goes on: with another one the client would take what was called meanwhile for somebody else's.
      given.set(client, source);
      return before.answer(source);
    }
    // (Not known, after somebody was: nobody, until it is.)
    if ((before ?? null) === (source ?? null)) return;
    given.set(client, source);
    if (source) client.setAuth(source);
    else client.clearAuth();
  }, [client, source, wait]);
  return null;
}
