// A claim of the token in use, as a store. A function and not a client method, so apps that do not use it do not bundle it.
import type { AuthTokenFetcher, EmberClient } from "./client.ts";
import { jwtPayload } from "./jwt.ts";

export interface ClaimState {
  /**
   * - `"loading"`: the token source (`auth`, `setAuth`) has not answered yet.
   * - `"known"`: there is a token, and `value` is its claim (`undefined`: the token does not have it).
   * - `"signedOut"`: no token source, or it answered that there is no token.
   * - `"opaque"`: the token is not a JWT, so nothing in it can be read here.
   */
  readonly status: "loading" | "known" | "signedOut" | "opaque";
  readonly value: unknown;
}

/** The client, as far as this goes (its private members: this is its own code, out of the bundle of who does not use it). */
interface Host {
  readonly authFetcher: AuthTokenFetcher | undefined;
  readonly token: string | null;
  readonly tokenKnown: boolean;
  tokenInUse(): string | null;
  readonly claimListeners: Set<() => void>;
  authWatchers: Set<() => void> | undefined;
  fetchToken(): Promise<unknown>;
}

function claimOf(c: Host, name: string): ClaimState {
  if (!c.authFetcher || (c.tokenKnown && !c.token)) return { status: "signedOut", value: undefined };
  const token = c.tokenInUse();
  if (!token) return { status: "loading", value: undefined };
  const payload = jwtPayload(token);
  if (!payload) return { status: "opaque", value: undefined };
  return { status: "known", value: Object.prototype.hasOwnProperty.call(payload, name) ? payload[name] : undefined };
}

/**
 * One claim of the token in use (`"activeOrganizationId"`), for `useSyncExternalStore`: its listeners hear of a change in the
 * same turn in which the subscriptions of `fromAuth` functions move to another shard. While a source renews its token the claim is the one of
 * the token before, as those subscriptions stay where they are; after `setAuth` it is `"loading"`, since the new source
 * may answer for someone else (with `samePerson`, the one of the token before). A source that fails leaves it `"loading"`, and is asked again.
 *
 * **It is for the screen, and gives no right.** The client reads the token without checking it: what somebody may do is decided by
 * `ctx.auth` in the function.
 */
export function watchClaim(client: EmberClient, name: string): { subscribe(listener: () => void): () => void; getSnapshot(): ClaimState } {
  const c = client as unknown as Host;
  let last: ClaimState | undefined;
  let read: { token: string | null; known: boolean; source: unknown } | undefined;
  const getSnapshot = (): ClaimState => {
    const token = c.tokenInUse();
    if (last && read?.token === token && read.known === c.tokenKnown && read.source === c.authFetcher) return last;
    read = { token, known: c.tokenKnown, source: c.authFetcher };
    const next = claimOf(c, name);
    // A claim that is an object is a new one in each token, also when it says the same.
    if (last?.status === next.status && (last.value === next.value || JSON.stringify(last.value) === JSON.stringify(next.value))) return last;
    return (last = Object.freeze(next));
  };
  return {
    getSnapshot,
    subscribe: (listener) => {
      let told = getSnapshot();
      const onMove = () => {
        const now = getSnapshot();
        if (now === told) return;
        told = now;
        listener();
      };
      const auth = (c.authWatchers ??= new Set());
      // The first is told as the `fromAuth` subscriptions move; the second of `setAuth` and of a source that has no token.
      c.claimListeners.add(onMove);
      auth.add(onMove);
      if (c.authFetcher && !c.tokenKnown) void c.fetchToken().catch(() => undefined);
      return () => {
        c.claimListeners.delete(onMove);
        auth.delete(onMove);
      };
    },
  };
}
