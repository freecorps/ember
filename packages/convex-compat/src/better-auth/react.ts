// `@convex-dev/better-auth/react` (0.13.1) over @freecorps/ember-auth/react. README, "Better Auth".
import { useBetterAuthToken, type BetterAuthReactClient } from "@freecorps/ember-auth/react";
import { Component, createElement, Fragment, useCallback, useEffect, useMemo, useRef, type ReactNode } from "react";
import { Authenticated, ConvexProviderWithAuth, Effect, useConvexAuth } from "../auth.ts";
import type { AuthTokenFetcher, ConvexReactClient } from "../client.ts";
import { ConvexProvider, useQuery } from "../hooks.ts";
import type { CallableHere, EmptyObject, FunctionReference } from "../types.ts";

/** Better Auth's React client (`createAuthClient` of `better-auth/react`), with or without `convexClient()`. */
export type AuthClient = BetterAuthReactClient & { getSession(...args: never[]): Promise<unknown> };

type SetAuth = (fetchToken: AuthTokenFetcher, onChange: (isAuthenticated: boolean) => void, onRefreshChange?: (isRefreshing: boolean) => void) => void;

/** `ConvexProviderWithAuth` for whoever is signed in to `authClient`. `initialToken`: what `getToken()` gave the page. */
export function ConvexBetterAuthProvider({
  children,
  client,
  authClient,
  initialToken,
}: {
  children: ReactNode;
  client: { setAuth: SetAuth; clearAuth(): void };
  authClient: AuthClient;
  initialToken?: string | null | undefined;
}): ReactNode {
  /** `client`, which can be told to ask for a token again as it was told the last time. */
  const signing = useMemo(() => {
    let again: (() => void) | undefined;
    return {
      setAuth: (...how: Parameters<SetAuth>) => (again = () => client.setAuth(...how))(),
      clearAuth: () => ((again = undefined), client.clearAuth()),
      again: () => again?.(),
    };
  }, [client]);
  const { isLoading, isAuthenticated, sessionId, userId, fetchToken } = useBetterAuthToken(authClient, initialToken);
  // One function for a session, or the provider takes a new name of the user for another sign-in: it would be loading,
  // and what is below `Authenticated` gone.
  // eslint-disable-next-line react-hooks/exhaustive-deps
  const session = useMemo(() => ({ fetchToken }), [sessionId]);
  const fetchAccessToken = useCallback((o: { forceRefreshToken: boolean }) => session.fetchToken({ fresh: o.forceRefreshToken }), [session]);
  const useAuth = () => ({ isLoading, isAuthenticated, fetchAccessToken });
  // What the token says has changed (another active organization): no call goes out with the one before.
  const renew = () => {
    if (session.fetchToken !== fetchToken) {
      session.fetchToken = fetchToken;
      signing.again();
    }
  };
  const user = useRef(userId);
  // Another user's session: what the client has of the one before goes now, not once the new token is here (#1122). Convex's
  // `setAuth` cannot say it. (Only for another session: `userId` is a token's subject at first, which need not be the user's id.)
  const other = () => {
    if (user.current && userId && user.current !== userId) (client as Partial<ConvexReactClient>).ember?.setAuth(() => new Promise(() => {}), { otherPerson: true });
  };
  // (After `other`, which is below.)
  useEffect(() => void (user.current = userId));
  // Effects run in order: `other`, then the client asks for the new token before the children's effects call anything.
  return createElement(
    Fragment,
    null,
    createElement(Effect, { run: other, deps: [sessionId] }),
    createElement(
      ConvexProviderWithAuth,
      { client: signing, useAuth },
      createElement(ConvexProvider, { client: client as ConvexReactClient }, createElement(Effect, { run: renew, deps: [session, fetchToken] }), children),
    ),
  );
}

interface BoundaryProps {
  isAuthError: (error: unknown) => boolean;
  onUnauth: () => Promise<void>;
  renderFallback: (() => ReactNode) | undefined;
  children?: ReactNode;
}
class Boundary extends Component<BoundaryProps, { error?: unknown }> {
  override state: { error?: unknown } = {};
  static getDerivedStateFromError(error: unknown) {
    return { error };
  }
  override componentDidCatch(error: unknown) {
    if (this.props.isAuthError(error)) void this.props.onUnauth();
  }
  override render() {
    const { error } = this.state;
    // (Another error comes again from the children, for the boundary above.)
    return error !== undefined && this.props.isAuthError(error) ? this.props.renderFallback?.() : this.props.children;
  }
}

const Subscribed = ({ to }: { to: FunctionReference<"query", "public", EmptyObject> }): ReactNode => {
  useQuery(to);
  return null;
};

/**
 * Calls `onUnauth` when nobody is signed in, and when a query below throws an error that `isAuthError` knows: then
 * `renderFallback` takes the place of the children. `getAuthUserFn` is a query that throws one once the session is over.
 */
export function AuthBoundary<Query extends FunctionReference<"query", "public", EmptyObject>>({
  children,
  onUnauth,
  authClient,
  renderFallback,
  getAuthUserFn,
  isAuthError,
}: {
  children?: ReactNode;
  onUnauth: () => void | Promise<void>;
  authClient: AuthClient;
  renderFallback?: () => ReactNode;
  getAuthUserFn: Query & CallableHere<Query>;
  isAuthError: (error: unknown) => boolean;
}): ReactNode {
  const { isAuthenticated, isLoading } = useConvexAuth();
  const left = async () => {
    // Better Auth clears the cookies of a session that has ended.
    await authClient.getSession();
    await onUnauth();
  };
  useEffect(() => {
    if (!isLoading && !isAuthenticated) void left();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [isLoading, isAuthenticated]);
  return createElement(Boundary, { isAuthError, renderFallback, onUnauth: left }, createElement(Authenticated, null, createElement(Subscribed, { to: getAuthUserFn })), children);
}
