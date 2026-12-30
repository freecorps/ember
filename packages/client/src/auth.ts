// Whether the client is signed in, as a store. A function and not a client method, so apps that do not use it do not
// bundle it (the client itself only says that something moved: `authMoved`).
import type { AuthTokenFetcher, EmberClient } from "./client.ts";

export interface AuthState {
  /**
   * - `"loading"`: the token source has not answered, or an open socket does not run with its answer yet.
   * - `"authenticated"`: the source gave a token, and every open socket has it. The server may not have seen it yet: a
   *   token that it refuses is `"authenticated"` first, and `"refused"` then.
   * - `"unauthenticated"`: no token source, or it answered that there is no token.
   * - `"refused"`: the server refused the token, and the source had no newer one. Until it gives one (or `setAuth`),
   *   the sockets that refused it run signed out, or not at all.
   */
  readonly status: "loading" | "authenticated" | "unauthenticated" | "refused";
  /**
   * The server refused the token as expired or revoked, and the source was asked for a newer one: what was refused
   * waits for it. Or the token expired and the source did not give a newer one yet (it takes long, it failed, or it
   * answered the same): it is asked again, later each time. Not shown: a token renewed before it expires (nothing
   * waits), and one call over HTTP refused as expired (only it waits).
   */
  readonly refreshing: boolean;
}

interface AnyConn {
  readonly helloSent: boolean;
  readonly reauth?: unknown;
  readonly freshNext?: boolean;
}

/** The client, as far as this goes (its private members: this is its own code, out of the bundle of who does not use it). */
interface Host {
  readonly authFetcher: AuthTokenFetcher | undefined;
  readonly token: string | null;
  readonly tokenKnown: boolean;
  readonly renewing: boolean;
  readonly tokenInFlight: Promise<unknown> | null;
  readonly tokenInFlightFresh: boolean;
  readonly refused: string | null;
  readonly refreshTimer: unknown;
  readonly refreshOwed: boolean;
  readonly closed: boolean;
  readonly conns: ReadonlyMap<string, AnyConn>;
  authWatchers: Set<() => void> | undefined;
  reauthAll(): Promise<void>;
  behind(conn: AnyConn): boolean;
  expired(): boolean;
  endOf(token: string | null): number | null;
}

function statusOf(c: Host): AuthState["status"] {
  if (!c.authFetcher) return "unauthenticated";
  if (!c.tokenKnown) return c.renewing ? "authenticated" : "loading";
  if (!c.token) return "unauthenticated";
  if (c.token === c.refused) return "refused";
  // A socket that said `hello` with an earlier token runs as whoever that was, until it is sent this one.
  for (const conn of c.conns.values()) if (conn.helloSent && c.behind(conn)) return "loading";
  return "authenticated";
}

/**
 * Whether the client is signed in, for `useSyncExternalStore`: it follows the token source (`auth`, `setAuth`), its
 * refreshes and the server's refusals, and opens no connection to learn it. While `status` is `"authenticated"` no
 * request leaves without the token. Listening asks the source for its token, if nothing did yet; a source that throws
 * leaves it `"loading"` (the error goes to `onError`) until the next request asks again.
 */
export function watchAuth(client: EmberClient): { subscribe(listener: () => void): () => void; getSnapshot(): AuthState } {
  const c = client as unknown as Host;
  let last: AuthState | undefined;
  const getSnapshot = (): AuthState => {
    const status = statusOf(c);
    const refreshing = status === "authenticated" && (c.renewing || (c.expired() && (c.refreshTimer !== null || c.refreshOwed || c.tokenInFlight !== null)) || (c.tokenInFlight !== null && c.tokenInFlightFresh) || [...c.conns.values()].some((x) => x.reauth || x.freshNext));
    return last?.status === status && last.refreshing === refreshing ? last : (last = Object.freeze({ status, refreshing }));
  };
  return {
    getSnapshot,
    subscribe: (listener) => {
      let told = getSnapshot();
      let timer: ReturnType<typeof setTimeout> | undefined;
      // Nothing else happens when the token expires while its renewal hangs.
      const atExpiry = () => {
        clearTimeout(timer);
        const left = (c.endOf(c.token) ?? 0) - Date.now();
        if (left > 0 && left < 2 ** 31 && !c.closed) timer = setTimeout(onMove, left);
      };
      const onMove = () => {
        atExpiry();
        const now = getSnapshot();
        if (now === told) return;
        told = now;
        listener();
      };
      const all = (c.authWatchers ??= new Set());
      all.add(onMove);
      if (c.authFetcher && !c.tokenKnown && !c.tokenInFlight) void c.reauthAll();
      atExpiry();
      return () => {
        clearTimeout(timer);
        all.delete(onMove);
      };
    },
  };
}
