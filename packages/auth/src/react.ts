/**
 * The browser's side of a Better Auth session for Ember: who is signed in, from Better Auth's own React client, and the
 * tokens that Ember's clients send. A page rendered on a server hands over its token, and the browser goes on with it.
 * README, "TanStack Start".
 */
import { createElement, Fragment, useCallback, useEffect, useRef, useState, type ReactNode } from "react";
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
/**
 * What an auth client has said of who is signed in, counted in session signals: Better Auth gives one when a call of its own
 * touched the session (a sign-out, a sign-in, a new name), and asks after it. At any time:
 * - A client is in doubt when `failed` is more than `answered` and than its `settled`: its user may have signed out.
 * - Who empties it for that settles it, so a user who is still signed in loses the screen at most once for each signal.
 * - A sign-out is a signal, and its question ends as nobody or as a doubt: in both the client asks who it is anew.
 */
interface Heard {
  /** How many there were, from the first provider on: a token from before one is of the session before it. */
  signals: number;
  /** Of these, how many there were when Better Auth last said who it is, or that it is nobody. Only `hear` writes it, and `failed`. */
  answered?: number;
  /** And when it last could not say. */
  failed: number;
  /** For each Ember client, the `failed` that its source is from after. Written with each source. */
  settled: WeakMap<object, number>;
  /** What was heard last: seen again, it is no answer to a signal that came after it. */
  last?: object;
}
const heard = new WeakMap<object, Heard>();
/** Those whose signals are counted: for as long as the auth client lives, since a source goes on after its provider has left. */
const counted = new WeakSet<Heard>();
const heardOf = (authClient: object): Heard => {
  const is = heard.get(authClient) ?? { signals: 0, failed: 0, settled: new WeakMap() };
  heard.set(authClient, is);
  return is;
};
const inDoubt = ({ answered = 0, failed }: Heard, settled = 0) => failed > Math.max(answered, settled);
type Said = ReturnType<BetterAuthReactClient["useSession"]>;
const couldNotSay = (error: unknown) => !!error && statusOf(error) !== 401;
/** (The session that Better Auth keeps while it asks, or when it could not say, is no answer.) */
function hear(authClient: object, said: Said): void {
  const is = heardOf(authClient);
  if (is.last === said) return;
  is.last = said;
  if (said.isPending || said.isRefetching) return;
  if (couldNotSay(said.error)) return void (is.failed = is.signals);
  is.answered = is.signals;
  // The next one that fails is a first one again.
  const tried = retries.get(authClient);
  if (tried) tried.n = 0;
}
/** Of those that could not say yet: how often they were asked again, the next time, and how many components wait for it. */
const retries = new WeakMap<object, { n: number; users: number; timer?: ReturnType<typeof setTimeout> | undefined }>();
/**
 * How many of its `signals` a `/token` sent after them has answered from the Auth object. Until then a call sends `none`: a grant
 * from before this page's own write may be in the Worker's cache (docs/design/auth-refresh.md §5.1).
 */
const renewed = new WeakMap<object, number>();
/** Those whose last `none` was answered with a 5xx: the next question goes without the header, as a second try does. */
const failed = new WeakSet<object>();
/** What the session of a `fetchToken` was made of (`madeOf`): undefined for a page's token's. */
const madeBy = new WeakMap<object, string | undefined>();
/** Only to the page's own origin: another one's CORS may refuse the header, and the call with it. */
const samePage = (url: string | URL): boolean => {
  const page = (globalThis as { location?: { href: string; origin: string } }).location;
  return !!page && new URL(url, page.href).origin === page.origin;
};
/** The longest grant that Ember's Worker puts in its cookie (`MAX_GRANT_COOKIE` of refresh/cookie.ts). */
const MAX_COOKIE = 3800;

const signalOf = (authClient: BetterAuthReactClient) => authClient.$store?.atoms.$sessionSignal as { listen(listener: () => void): () => void } | undefined;
const sessionOf = (authClient: BetterAuthReactClient) => authClient.$store?.atoms.session as { get(): Said; listen(listener: () => void): () => void } | undefined;

/** `initialToken`: what `getToken()` gave the page on the server. Read once, by the first component that uses it. */
export function useBetterAuthToken(authClient: BetterAuthReactClient, initialToken?: string | null): BetterAuthToken {
  const answer = authClient.useSession();
  const { data, isPending, isRefetching, error, refetch } = answer;
  const [first, setFirst] = useState(() => (initialToken && !started.has(authClient) ? { held: ofPage(initialToken), sid: claimsOf(initialToken).sid, sub: claimsOf(initialToken).sub } : undefined));
  useEffect(() => void started.add(authClient), [authClient]);

  const session = data?.session as { id?: unknown; userId?: unknown } | null | undefined;
  // The page's token stands for the session until it is known who is signed in, and never again: after a sign-out, Better
  // Auth is as pending as at the start whenever it asks (the window has the focus again). A 5xx or no network says nothing.
  const known = !!session || (!isPending && !couldNotSay(error));
  if (first && known) setFirst(undefined);
  // (Where there is the session itself, the effect below hears it.)
  if (!sessionOf(authClient)) hear(authClient, answer);
  // A question that failed says nothing: what was known before it still is, and with nothing known it is asked again.
  // (A page rendered for nobody is known to be nobody's, until a signal.)
  const { answered, signals } = heardOf(authClient);
  const unknown = !known && (answered === undefined ? initialToken !== null || signals > 0 : answered < signals);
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
  const settled = useRef(0);
  const held = useRef(first?.held);
  const calls = useRef(0);
  const asked = useRef<{ turn: string; fresh: boolean; token: Promise<string | null> } | undefined>(undefined);
  useEffect(() => {
    const is = heardOf(authClient);
    const signal = signalOf(authClient);
    if (!counted.has(is)) signal?.listen(() => void is.signals++);
    counted.add(is);
    settled.current = is.signals;
    const session = sessionOf(authClient);
    // (At once, not when it is rendered: a signal may come in between.)
    const now = () => hear(authClient, session!.get());
    if (session) now();
    const deaf = session?.listen(now);
    const off = signal?.listen(() => setFirst(undefined));
    // (`watch` begins in a microtask too: nothing is missed in between.)
    return () => (off?.(), deaf && queueMicrotask(deaf));
  }, [authClient]);
  const isAuthenticated = !!session || (first !== undefined && !known);
  const sid = session ? session.id : isAuthenticated ? first!.sid : undefined;
  const uid = session ? ((data!.user as { id?: unknown } | null | undefined)?.id ?? session.userId) : isAuthenticated ? first!.sub : undefined;
  const made = session ? madeOf(data!) : undefined;
  const [now, setNow] = useState<{ sid: unknown; made: string | undefined; turn: number }>({ sid, made, turn: 0 });
  if (made !== undefined && now.made !== made) {
    // The session that the page's token is of, loaded: nothing new.
    const same = now.sid === sid && now.made === undefined;
    setNow({ sid, made, turn: same ? now.turn : now.turn + 1 });
  }

  // The question after a signal ended without an answer, and Better Auth keeps the session it had: `/token` says whether
  // there still is one.
  useEffect(() => {
    const is = heardOf(authClient);
    if (!session || !couldNotSay(error) || !inDoubt(is, settled.current)) return;
    settled.current = is.failed;
    setNow((n) => ({ ...n, turn: n.turn + 1 }));
  }, [authClient, data, error, isRefetching]);

  const fetchToken = useCallback(
    async ({ fresh = false, as = now }: { fresh?: boolean; as?: Session } = {}): Promise<string | null> => {
      const signaled = heardOf(authClient).signals;
      const mine = `${as.turn} ${signaled}`;
      const ours = (token: string) => {
        const { sid } = claimsOf(token);
        return sid === undefined || as.sid === undefined || sid === as.sid;
      };
      const kept = held.current;
      if (!fresh && kept?.turn === mine && ours(kept.token) && kept.end !== null && kept.end - MARGIN_MS > Date.now()) return kept.token;
      if (asked.current?.turn === mine && (asked.current.fresh || !fresh)) return asked.current.token;
      const call = ++calls.current;
      const renews = signaled > (renewed.get(authClient) ?? 0);
      let none = false;
      // Whether the answer ends the `none` of the calls after it.
      let ends = false;
      // `now`: made from the session as it is; Ember's Worker answers no such call by itself.
      const get = (now: boolean) =>
        authClient.$fetch("/token", {
          method: "GET",
          throw: false,
          redirect: "manual",
          ...(now && {
            query: { disableCookieCache: true },
            // It leaves the Worker's cache as it was: the next call has to bring this answer's grant, which the cookie does.
            onResponse: ({ request, response }) => {
              const grant = response.headers.get("set-auth-grant");
              ends = !!grant && grant.length <= MAX_COOKIE && !request.headers.has("authorization");
            },
          }),
          ...(!now &&
            renews && {
              onRequest: ({ url, headers }) => {
                if ((none = samePage(url))) headers.set("x-ember-grant", "none");
              },
            }),
        });
      const tokenOf = (data: unknown) => (data as { token?: unknown } | null | undefined)?.token;
      const reply = async () => {
        if (fresh || (renews && failed.delete(authClient))) return get(true);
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
          if (!ours(got)) {
            // Another session is in the cookie by now (a sign-in in another tab): Better Auth asks which.
            // (No doubt of ours: `/token` has just answered, and would be asked in a circle.)
            const is = heardOf(authClient);
            const open = is.signals > Math.max(is.answered ?? 0, settled.current);
            authClient.$store?.notify("$sessionSignal");
            if (!open) settled.current = is.signals;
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
  madeBy.set(fetchToken, now.made);
  // (`now.sid`, not `sid`: in the pass that React drops for `setNow`, `fetchToken` is still the last session's.)
  return { isLoading: (isPending || unknown) && !isAuthenticated, isAuthenticated, sessionId: isAuthenticated && typeof now.sid === "string" ? now.sid : undefined, userId: typeof uid === "string" ? uid : undefined, fetchToken };
}

/** What is used of an `EmberClient`. */
interface TokenClient {
  setAuth(fetcher: (options?: { fresh?: boolean }) => Promise<string | null>, options?: { samePerson?: boolean; otherPerson?: boolean }): void;
  clearAuth(): void;
}
type Source = BetterAuthToken["fetchToken"];
/** The session that a token is to be of, whatever the client asks (`sid` undefined: any), and the turn its token is held under. */
interface Session {
  sid: unknown;
  turn: number | string;
}
type Ask = (options?: { fresh?: boolean; as?: Session }) => Promise<string | null>;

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
  /** The provider that gave it. */
  by: object;
  /** Whose it is: the next one of the same session is the same person's. */
  sessionId?: string | undefined;
  /** Whom that session is of: undefined when it does not say. */
  userId?: string | undefined;
}
/** The token source each client has from a provider. One given twice is another user to the client (but for `samePerson`), and empties it. */
const given = new WeakMap<object, Given>();
/** The providers on the page, by client. */
const mounted = new WeakMap<object, Set<object>>();
/** Ends `watch`, by client. */
const watched = new WeakMap<object, () => void>();

/** `EmberClient`'s own fields, read as `watchAuth` does. `authWatchers` are told of each `setAuth` and of `close()`. */
interface Host {
  readonly authFetcher?: unknown;
  readonly closed: boolean;
  authWatchers: Set<() => void> | undefined;
}

/**
 * What a provider does, for a client whose last one has left the page (#931): it follows Better Auth's session (its own
 * calls, another tab's) from the source that the client has. The same session as that source's, with something new in it:
 * the same person, and what is on the screen stays. Any other, or a question after a signal that had no answer: nobody
 * knows that it is the same person, and nothing is read or written as the one before from then on. Nobody: signed out, and
 * this ends. So it does with a provider that comes back, and when the client has a source that is not from here, or none, or
 * is closed. False: there is nothing to follow.
 */
function watch(client: TokenClient, authClient: BetterAuthReactClient, ask: Ask, by: object): boolean {
  const host = client as unknown as Host;
  const session = sessionOf(authClient);
  const says = heardOf(authClient);
  let is = given.get(client)!;
  const ours = () => !host.closed && host.authFetcher === is.held;
  if (!session || !ours()) return false;
  let made = madeBy.get(is.source!);
  let turn = 0;
  const give = (sid?: unknown, userId?: unknown) => {
    const as = { sid, turn: `left ${++turn}` };
    const source: Source = async (options) => {
      const token = await ask({ ...options, as });
      // Which session it is, when Better Auth could not say.
      if (token && as.sid === undefined) (as.sid = next.sessionId = claimsOf(token).sid as string | undefined), (next.userId = claimsOf(token).sub as string | undefined);
      return token;
    };
    const { answer, held, sessionId } = is;
    const next = { source, held: answer ? held : source, by, sessionId: sid, userId } as Given;
    given.set(client, (is = next));
    says.settled.set(client, says.failed);
    if (answer) answer(source);
    else client.setAuth(source, sid !== undefined && sid === sessionId ? { samePerson: true } : { otherPerson: true });
  };
  const look = () => {
    const said = session.get();
    hear(authClient, said);
    const { data, error, isPending, isRefetching } = said;
    if (isPending || isRefetching) return;
    const now = data?.session as { id?: unknown; userId?: unknown } | null | undefined;
    const settled = says.settled.get(client) ?? 0;
    if (couldNotSay(error)) {
      if (inDoubt(says, settled) || is.answer) (made = undefined), give();
    } else if (now) {
      const before = made;
      made = madeOf(data!);
      // (`before` undefined: the source is of a page's token, or of `/token` alone. A session that says more is nothing new.)
      const same = now.id === undefined ? before !== undefined : now.id === is.sessionId;
      if (is.answer || !same || (before === undefined ? (says.answered ?? 0) > settled : before !== made)) give(now.id, (data!.user as { id?: unknown } | null | undefined)?.id ?? now.userId);
    } else {
      const { answer } = is;
      end();
      given.set(client, { source: null, held: null, by });
      if (answer) answer(null);
      else client.clearAuth();
    }
  };
  const moved = () => void (ours() || end());
  const offs = [session.listen(look), () => host.authWatchers!.delete(moved)];
  const end = () => (offs.forEach((off) => off()), void watched.delete(client));
  (host.authWatchers ??= new Set()).add(moved);
  watched.set(client, end);
  look();
  return true;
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
  // Effects run in order: the client has the token before the children subscribe.
  return createElement(Fragment, null, createElement(Token, { client, authClient, source: isLoading ? undefined : isAuthenticated ? fetchToken : null, wait: initialToken !== null, fetchToken, sessionId, userId }), children);
}

interface TokenProps {
  client: TokenClient;
  authClient: BetterAuthReactClient;
  /** Null: nobody. Undefined: not known. */
  source: Source | null | undefined;
  /** What is called while it is not known waits, and is not nobody's. */
  wait: boolean;
  fetchToken: Source;
  sessionId: string | undefined;
  userId: string | undefined;
}
function Token({ client, authClient, source, wait, fetchToken, sessionId, userId }: TokenProps) {
  const [me] = useState(() => ({ knew: false }));
  useEffect(() => {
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
    if (!before?.answer && (before?.source ?? null) === source) return;
    const says = heardOf(authClient);
    const doubt = inDoubt(says, says.settled.get(client));
    says.settled.set(client, says.failed);
    // The same source goes on: with another one the client would take what was called meanwhile for somebody else's.
    if (before?.answer) return before.answer(source);
    // Somebody else (a sign-in in another tab, say): until the new source answers, the client would else keep the values of the
    // one before up to date, and hand them to whoever asks (#1122).
    if (source && before?.source && userId !== undefined && before.userId !== undefined && before.userId !== userId) client.setAuth(source, { otherPerson: true });
    // The session says something new (another active organization): the screen stays, but for what its next token changes.
    else if (source && before?.source && sessionId !== undefined && before.sessionId === sessionId && !doubt) client.setAuth(source, { samePerson: true });
    else if (source) client.setAuth(source);
    else client.clearAuth();
  }, [client, authClient, source, wait, me, sessionId, userId]);

  useEffect(() => {
    const all = mounted.get(client) ?? new Set();
    mounted.set(client, all.add(me));
    watched.get(client)?.();
    return () => {
      all.delete(me);
      // The last one is gone. (Not when another one is there by now: this one again in StrictMode or with another
      // `fetchToken`, or one in its place.)
      queueMicrotask(() => {
        const before = given.get(client);
        if (all.size || !before?.source || watched.has(client) || watch(client, authClient, fetchToken, me) || !before.answer) return;
        // While it waits: nobody hears Better Auth's answer any more, and `/token` says it too.
        const alone: Source = () => fetchToken({ fresh: true });
        given.set(client, { source: alone, held: before.held, by: me });
        before.answer(alone);
      });
    };
  }, [client, authClient, fetchToken, me]);
  return null;
}
