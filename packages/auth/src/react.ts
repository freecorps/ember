/**
 * The browser's side of a Better Auth session for Ember: who is signed in, from Better Auth's own React client, and the
 * tokens that Ember's clients send. A page rendered on a server hands over its token, and the browser goes on with it.
 * README, "TanStack Start".
 */
import { createElement, Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
import { retryAfterMs } from "@freecorps/ember-values/retry-after";
import { tokenEnd } from "@freecorps/ember-values/token-end";

/** What is used of a Better Auth client (`createAuthClient` of `better-auth/react`). */
export interface BetterAuthReactClient {
  useSession(): { data: { session?: object | null; user?: object | null } | null | undefined; isPending: boolean; isRefetching?: boolean; error?: unknown; refetch(): unknown };
  $fetch(path: string, options?: { method?: "GET"; query?: Record<string, unknown>; throw?: false; redirect?: "manual"; onRequest?(request: { url: string | URL; headers: Headers }): void; onResponse?(context: { request: { headers: Headers }; response: Response }): void }): Promise<{ data?: unknown; error?: unknown }>;
  /** Better Auth's own: `$sessionSignal` changes when a call of this client (a sign-out, a sign-in) touched the session. */
  $store?: { notify(signal: string): void; atoms: Record<string, unknown> };
}

export interface BetterAuthToken {
  /** Not known yet whether someone is signed in. A question that failed (no network, a 5xx) is asked again. */
  isLoading: boolean;
  isAuthenticated: boolean;
  /** Whose the token is: the same while the session is, also when `fetchToken` changes. */
  sessionId: string | undefined;
  /** Better Auth's id of who is signed in. Of a page's token, until the session is here: its `sub`. */
  userId: string | undefined;
  /**
   * The session's token; null when the session has ended. Rejects when the server could not say (no network, a 5xx).
   * Another function for each session, and when what the token says changes (another active organization).
   */
  fetchToken(options?: { fresh?: boolean }): Promise<string | null>;
}

/** A token this close to its end is not given any more. */
const MARGIN_MS = 30_000;

function claimsOf(token: string): { sid?: unknown; sub?: unknown; exp?: unknown; iat?: unknown } {
  try {
    return JSON.parse(atob(token.split(".")[1]!.replace(/-/g, "+").replace(/_/g, "/"))) as object;
  } catch {
    return {};
  }
}
const statusOf = (error: unknown) => (error as { status?: unknown } | null | undefined)?.status;
type Said = ReturnType<BetterAuthReactClient["useSession"]>;
/** Better Auth has said who is signed in (a 401: nobody). The session that it keeps while it asks, or after a failure, may be over. */
const hasSaid = ({ isPending, isRefetching, error }: Said) => !isPending && !isRefetching && (!error || statusOf(error) === 401);
/** A token as it is held: `end` is when it ends on this device's clock, which may be wrong (`tokenEnd`, #819). */
interface Held {
  /** Which session it is of: `now.turn` and `signals`. */
  turn: string;
  call: number;
  token: string;
  end: number | null;
}
const endOf = (token: string, last?: Held | undefined) => tokenEnd(claimsOf(token), MARGIN_MS, last && { token: claimsOf(last.token), end: last.end });
/** The page's token may be from a while ago: with a clock that is not what its times say, nobody knows how much of it is left. */
const ofPage = (token: string): Held | undefined => {
  const end = endOf(token);
  return end === Number(claimsOf(token).exp) * 1000 ? { turn: "0 0", call: 0, token, end } : undefined;
};

/** What a token is made of, without the times that every use of the session moves. */
const TIMES = new Set(["createdAt", "updatedAt", "expiresAt", "token"]);
const madeOf = (data: object) => JSON.stringify(data, (key, value: unknown) => (TIMES.has(key) ? undefined : value));

/** Auth clients whose page's token was taken: a provider mounted later does not start from it again. */
const started = new WeakSet<object>();
/** What auth clients last said of who is signed in, or that nobody is; `over`: a signal came after it. */
const told = new WeakMap<object, { answer: object | undefined; over: boolean }>();
/** Of those that could not say yet: how often they were asked again, the next time, and how many components wait for it. */
const retries = new WeakMap<object, { n: number; users: number; timer?: ReturnType<typeof setTimeout> | undefined }>();
/**
 * How many session signals each auth client gave: a token from before one, or asked for before it, is of the session before
 * it. Counted for as long as the auth client lives, since a source goes on in a client after its provider has left.
 */
const signals = new WeakMap<object, number>();
/**
 * Of these, how many a `/token` sent after them has answered from the Auth object. Until then a call sends `none`: a grant
 * from before this page's own write may be in the Worker's cache (docs/design/auth-refresh.md §5.1).
 */
const renewed = new WeakMap<object, number>();
/** Those whose last `none` was answered with a 5xx: the next question goes without the header, as a second try does. */
const failed = new WeakSet<object>();
/** The `fetchToken`s made because a signal's question had no answer: whoever was there may have signed out. */
const doubted = new WeakSet<object>();
/** Only to the page's own origin: another one's CORS may refuse the header, and the call with it. */
const samePage = (url: string | URL): boolean => {
  const page = (globalThis as { location?: { href: string; origin: string } }).location;
  return !!page && new URL(url, page.href).origin === page.origin;
};
/** The longest grant that Ember's Worker puts in its cookie (`MAX_GRANT_COOKIE` of refresh/cookie.ts). */
const MAX_COOKIE = 3800;

/** `initialToken`: what `getToken()` gave the page on the server. Read once, by the first component that uses it. */
export function useBetterAuthToken(authClient: BetterAuthReactClient, initialToken?: string | null): BetterAuthToken {
  const answer = authClient.useSession();
  const { data, isPending, isRefetching, error, refetch } = answer;
  const [first, setFirst] = useState(() => (initialToken && !started.has(authClient) ? { held: ofPage(initialToken), sid: claimsOf(initialToken).sid, sub: claimsOf(initialToken).sub } : undefined));
  useEffect(() => void started.add(authClient), [authClient]);

  const session = data?.session as { id?: unknown; userId?: unknown } | null | undefined;
  // The page's token stands for the session until it is known who is signed in, and never again: after a sign-out, Better
  // Auth is as pending as at the start whenever it asks (the window has the focus again). A 5xx or no network says nothing.
  const known = !!session || (!isPending && (!error || statusOf(error) === 401));
  if (first && known) setFirst(undefined);
  // (Rendered again after a signal, before Better Auth asks: still the answer from before it.)
  if (known && told.get(authClient)?.answer !== answer) {
    told.set(authClient, { answer, over: false });
    // The next one that fails is a first one again.
    const tried = retries.get(authClient);
    if (tried) tried.n = 0;
  }
  // A question that failed says nothing: what was known before it still is, and with nothing known it is asked again.
  // (A page rendered for nobody is known to be nobody's, until a signal.)
  const unknown = !known && told.get(authClient)?.over !== false && (initialToken !== null || told.get(authClient)?.over === true);
  useEffect(() => {
    if (!unknown || isPending) return;
    const tried = retries.get(authClient) ?? { n: 0, users: 0 };
    retries.set(authClient, tried);
    // (One question for all the components that use this. Also when it failed again and nothing was rendered in between.)
    const later = () => {
      if (tried.users) tried.timer ??= setTimeout(ask, Math.min(250 * 2 ** tried.n, 30_000));
    };
    const ask = () => {
      tried.timer = undefined;
      tried.n++;
      // (`useSession` says how it went.)
      Promise.resolve(refetch()).then(later, later);
    };
    tried.users++;
    later();
    return () => {
      if (--tried.users) return;
      clearTimeout(tried.timer);
      tried.timer = undefined;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [authClient, unknown, isPending]);
  // Nor after a sign-out of this page, whose next answer may never come. (A signal before the first answer that is no
  // sign-out clears the client too, and sets it again for the same user when the answer comes.)
  const doubt = useRef(false);
  const held = useRef(first?.held);
  const calls = useRef(0);
  const asked = useRef<{ turn: string; of: unknown; fresh: boolean; token: Promise<string | null> } | undefined>(undefined);
  useEffect(() => {
    const signal = authClient.$store?.atoms.$sessionSignal as { listen(listener: () => void): () => void } | undefined;
    if (!signals.has(authClient)) {
      signals.set(authClient, 0);
      signal?.listen(() => void signals.set(authClient, signals.get(authClient)! + 1));
    }
    return signal?.listen(() => {
      doubt.current = true;
      told.set(authClient, { answer: told.get(authClient)?.answer, over: true });
      setFirst(undefined);
    });
  }, [authClient]);
  const isAuthenticated = !!session || (first !== undefined && !known);
  const sid = session ? session.id : isAuthenticated ? first!.sid : undefined;
  const uid = session ? ((data!.user as { id?: unknown } | null | undefined)?.id ?? session.userId) : isAuthenticated ? first!.sub : undefined;
  const made = session ? madeOf(data!) : undefined;
  const [now, setNow] = useState<{ sid: unknown; made: string | undefined; turn: number; doubted?: boolean }>({ sid, made, turn: 0 });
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
    if (session && error && statusOf(error) !== 401) setNow((n) => ({ ...n, turn: n.turn + 1, doubted: true }));
  }, [data, error, isRefetching]);

  const fetchToken = useCallback(
    async ({ fresh = false, of = now.sid, whoever = false }: { fresh?: boolean; of?: unknown; whoever?: boolean } = {}): Promise<string | null> => {
      const signaled = signals.get(authClient) ?? 0;
      const mine = `${now.turn} ${signaled}`;
      const ours = (token: string) => {
        const { sid } = claimsOf(token);
        return sid === undefined || of === undefined || sid === of;
      };
      const kept = held.current;
      if (!fresh && kept?.turn === mine && ours(kept.token) && kept.end !== null && kept.end - MARGIN_MS > Date.now()) return kept.token;
      if (!whoever && asked.current?.turn === mine && asked.current.of === of && (asked.current.fresh || !fresh)) return asked.current.token;
      const call = ++calls.current;
      const renews = signaled > (renewed.get(authClient) ?? 0);
      let none = false;
      // Whether the answer ends the `none` of the calls after it.
      let ends = false;
      let later: number | undefined;
      // `now`: made from the session as it is; Ember's Worker answers no such call by itself.
      const get = (now: boolean) =>
        authClient.$fetch("/token", {
          method: "GET",
          throw: false,
          redirect: "manual",
          ...(now && { query: { disableCookieCache: true } }),
          onResponse: ({ request, response }) => {
            later = retryAfterMs(response.headers);
            if (!now) return;
            // It leaves the Worker's cache as it was: the next call has to bring this answer's grant, which the cookie does.
            const grant = response.headers.get("set-auth-grant");
            ends = !!grant && grant.length <= MAX_COOKIE && !request.headers.has("authorization");
          },
          ...(!now &&
            renews && {
              onRequest: ({ url, headers }) => {
                if ((none = samePage(url))) headers.set("x-ember-grant", "none");
              },
            }),
        });
      const tokenOf = (data: unknown) => (data as { token?: unknown } | null | undefined)?.token;
      const reply = async () => {
        if (fresh || whoever || (renews && failed.delete(authClient))) return get(true);
        try {
          const first = await get(false);
          ends = true;
          const status = Number(statusOf(first.error));
          // (401: no session. 429 and a 5xx: the server's own, which a second call would only load more. But a 5xx may be
          // what refuses the header, too: the next question goes without it.)
          if (none && status >= 500) failed.add(authClient);
          if (!none || typeof tokenOf(first.data) === "string" || status === 401 || status === 429 || status >= 500) return first;
        } catch (e) {
          if (!none) throw e;
        }
        // Something in front of the server may refuse the header: once without it. (Not a bare call, whose answer could be
        // from before the write.)
        ends = false;
        return get(true);
      };
      const token = reply().then(({ data, error }) => {
        const got = tokenOf(data);
        if (typeof got === "string") {
          if (renews && ends) renewed.set(authClient, Math.max(signaled, renewed.get(authClient) ?? 0));
          if (!whoever && !ours(got)) {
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
        // (429: as `isRateLimited` of ember-client knows it, whose client waits that long.)
        const limited = status === 429 ? { code: "RateLimited", data: later === undefined ? {} : { retryAfterMs: later } } : {};
        throw Object.assign(new Error(`auth: /token ${status ? `answered ${String(status)}` : "gave no token"}`), limited);
      });
      const ask = { turn: mine, of, fresh, token };
      if (!whoever) asked.current = ask;
      try {
        return await token;
      } finally {
        if (asked.current === ask) asked.current = undefined;
      }
    },
    [authClient, now.turn, now.sid],
  );
  if (now.doubted) doubted.add(fetchToken);
  // (`now.sid`, not `sid`: in the pass that React drops for `setNow`, `fetchToken` is still the last session's.)
  return { isLoading: (isPending || unknown) && !isAuthenticated, isAuthenticated, sessionId: isAuthenticated && typeof now.sid === "string" ? now.sid : undefined, userId: typeof uid === "string" ? uid : undefined, fetchToken };
}

const sessionIn = (said: Said | undefined) => said?.data?.session as { id?: unknown; userId?: unknown } | null | undefined;
/** The session id of nobody. */
const NOBODY = "";
/** What is used of an `EmberClient`. */
interface TokenClient {
  setAuth(fetcher: (options?: { fresh?: boolean }) => Promise<string | null>, options?: { samePerson?: boolean; otherPerson?: boolean }): void;
  clearAuth(): void;
}
type Source = BetterAuthToken["fetchToken"];
/**
 * `of`: the session that the token is to be of, for another one than the provider's. `whoever`: of whoever is signed in now. A token
 * that is held for `of` will do, and else the answer is to a question of its own, sent now, which no cache answers.
 */
type Ask = (options?: { fresh?: boolean; of?: unknown; whoever?: boolean }) => Promise<string | null>;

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

interface Given {
  source: Source | null;
  /** What the client has: the source, or the one that waited and goes on as it. */
  held: Source | null;
  /** It waits (`waiting`). */
  answer?(is: Source | null): void;
  /** It waited, its provider has left, and `/token` has not answered yet. */
  asks?: boolean;
  /** The provider that gave it. */
  by: object;
  /** Better Auth's answer that is older than what `/token` has named this session by. */
  past?: Said | undefined;
  /** Whose it is: the next one of the same session is the same person's. */
  sessionId?: string | undefined;
  /** Whom that session is of: undefined when it does not say. */
  userId?: string | undefined;
}
/** The token source each client has from a provider. One given twice is another user to the client (but for `samePerson`), and empties it. */
const given = new WeakMap<object, Given>();
/** The providers on the page, by client. */
const mounted = new WeakMap<object, Set<object>>();
/** What `watch` follows, and its end, by client. */
const watched = new WeakMap<object, { of: BetterAuthReactClient; end(): void }>();

const sessionOf = (authClient: BetterAuthReactClient) => authClient.$store?.atoms.session as { get(): Said; listen(cb: () => void): () => void } | undefined;
/** `EmberClient`'s own fields, read as `watchAuth` does. `authWatchers` are told of each `setAuth` and of `close()`. */
interface Host {
  readonly authFetcher?: unknown;
  readonly closed: boolean;
  authWatchers: Set<() => void> | undefined;
}

/**
 * For a client whose last provider has left the page (#931): a sign-out, or another session, still reaches it. The client
 * keeps the source it has, and only a certain answer touches it: Better Auth's own or, when that could not say, `/token`'s.
 * While neither has one, everything stays as it is. Of two answers the newer one counts: Better Auth's from when it comes,
 * `/token`'s from when it was asked, so that it never undoes what Better Auth has said meanwhile. It ends with a sign-out,
 * with a provider that knows who is signed in, and when the client has a source that is not from here, or none, or is closed.
 */
function watch(client: TokenClient, authClient: BetterAuthReactClient, ask: Ask, by: object): void {
  const host = client as unknown as Host;
  const session = sessionOf(authClient);
  let is = given.get(client)!;
  /** Better Auth's last answer. (What it says while it asks, or when it could not say, is none.) */
  let last: Said | undefined;
  if (is.answer) {
    // The provider has left before Better Auth answered, which may never come: `/token` says who it is.
    const { answer, held } = is;
    const alone: Given = {
      source: async () => {
        const before = last;
        const token = await ask({ fresh: true, whoever: true });
        const newer = last === before ? undefined : last;
        const first = alone.asks;
        alone.asks = false;
        alone.sessionId = token === null ? NOBODY : (claimsOf(token).sid as string | undefined);
        alone.past = sessionIn(before)?.id === alone.sessionId ? undefined : before;
        if (!first || given.get(client) !== alone || !watched.has(client)) return token;
        // (Nobody: what was called meanwhile runs as nobody. A sign-in after it is for a provider to give.)
        if (token === null && !sessionIn(newer)) end();
        else {
          if (newer) act(newer);
          if (watched.has(client)) look();
        }
        return token;
      },
      held,
      by,
      asks: true,
    };
    given.set(client, (is = alone));
    answer(alone.source);
  }
  const ours = () => !host.closed && host.authFetcher === is.held;
  if (!session || !ours()) return;
  const nobody = () => {
    end();
    given.set(client, { source: null, held: null, by });
    client.clearAuth();
  };
  /** Another session than the client's: from now on nothing is read or written as the one before. */
  const other = (sessionId: unknown, userId?: unknown) => {
    // (Neither says which it is: not certain.)
    if (typeof sessionId !== "string" || is.sessionId === undefined || sessionId === is.sessionId) return;
    const source: Source = (options) => ask({ ...options, of: sessionId });
    given.set(client, (is = { source, held: source, by, sessionId, userId: typeof userId === "string" ? userId : undefined }));
    client.setAuth(source, { otherPerson: true });
  };
  const act = (said: Said) => {
    const now = sessionIn(said);
    if (now) other(now.id, (said.data!.user as { id?: unknown } | null | undefined)?.id ?? now.userId);
    else nobody();
  };
  let turn = 0;
  const look = () => {
    const said = session.get();
    if (said.isPending || said.isRefetching || said === last) return;
    const mine = ++turn;
    if (hasSaid(said)) last = said;
    // (It waited, and asks `/token` itself: until that has answered, nobody knows whose the client is.)
    if (is.asks) return;
    if (hasSaid(said)) return act(said);
    ask({ of: is.sessionId, whoever: true }).then(
      (token) => {
        if (mine !== turn || watched.get(client)?.end !== end) return;
        if (token === null) nobody();
        else other(claimsOf(token).sid);
      },
      () => undefined,
    );
  };
  const moved = () => void (ours() || end());
  const off = session.listen(look);
  const end = () => (off(), host.authWatchers!.delete(moved), void watched.delete(client));
  (host.authWatchers ??= new Set()).add(moved);
  watched.set(client, { of: authClient, end });
  look();
}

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
  const { isLoading, isAuthenticated, sessionId, userId, fetchToken } = useBetterAuthToken(authClient, initialToken);
  const said = authClient.useSession();
  // Effects run in order: the client has the token before the children subscribe.
  return createElement(Fragment, null, createElement(Token, { client, authClient, said, source: isLoading ? undefined : isAuthenticated ? fetchToken : null, wait: initialToken !== null, fetchToken, sessionId, userId }), children);
}

interface TokenProps {
  client: TokenClient;
  authClient: BetterAuthReactClient;
  /** What Better Auth says, as it was rendered. */
  said: Said;
  /** Null: nobody. Undefined: not known. */
  source: Source | null | undefined;
  /** What is called while it is not known waits, and is not nobody's. */
  wait: boolean;
  fetchToken: Source;
  sessionId: string | undefined;
  userId: string | undefined;
}
function Token({ client, authClient, said, source, wait, fetchToken, sessionId, userId }: TokenProps) {
  const [me] = useState(() => ({ knew: false }));
  const news = watched.has(client) ? said : undefined;
  useEffect(() => {
    // There was none on the page, and this one does not know better (Better Auth has not said, has said something else since
    // this was rendered, or `/token` was asked after it): what the client has stays, and so does who follows it.
    // (But for one of another auth client that has its page's token: what the client has is not of its session.)
    const left = watched.get(client);
    if (left && (source === undefined || left.of === authClient) && (!hasSaid(said) || sessionOf(authClient)?.get() !== said || given.get(client)?.past === said)) return;
    left?.end();
    const before = given.get(client);
    if (source === undefined) {
      // What the client has stays: nobody, or the source of a provider that was here before this one.
      if (before ? before.answer || !before.source || !me.knew : !wait) return;
      // (A sign-out of this page, maybe, while its first token was in use: that one is over at once.)
      if (before) client.clearAuth();
      const next = waiting();
      given.set(client, { ...next, held: next.source, by: me });
      return client.setAuth(next.source);
    }
    me.knew = source !== null;
    // Another provider on the page gave its own, and gives the next one too.
    if (source && before?.source && !before.answer && before.by !== me && mounted.get(client)?.has(before.by)) return;
    given.set(client, { source, held: before && (before.answer || before.source === source) ? before.held : source, by: me, sessionId, userId });
    // The same source goes on: with another one the client would take what was called meanwhile for somebody else's.
    if (before?.answer) return before.answer(source);
    if ((before?.source ?? null) === source) return;
    const same = sessionId !== undefined && before?.sessionId === sessionId;
    // Somebody else (a sign-in in another tab, say): until the new source answers, the client would else keep the values of the
    // one before up to date, and hand them to whoever asks (#1122).
    // (`userId` is a token's subject at first, which need not be the user's id: the same session is the same person.)
    if (source && before?.source && !same && userId !== undefined && before.userId !== undefined && before.userId !== userId) client.setAuth(source, { otherPerson: true });
    // The session says something new (another active organization): the screen stays, but for what its next token changes.
    else if (source && before?.source && same && !doubted.has(source)) client.setAuth(source, { samePerson: true });
    else if (source) client.setAuth(source);
    else client.clearAuth();
  }, [client, news, source, wait, me, sessionId, userId]);

  useEffect(() => {
    const all = mounted.get(client) ?? new Set();
    mounted.set(client, all.add(me));
    return () => {
      all.delete(me);
      // The last one is gone. (Not when another one is there by now: this one again in StrictMode or with another
      // `fetchToken`, or one in its place.)
      queueMicrotask(() => {
        if (!all.size && !watched.has(client) && given.get(client)?.source) watch(client, authClient, fetchToken, me);
      });
    };
  }, [client, authClient, fetchToken, me]);
  return null;
}
