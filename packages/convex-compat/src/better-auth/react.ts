// `@convex-dev/better-auth/react` (0.13.1) over @freecorps/ember-auth/react. README, "Better Auth".
import { useBetterAuthToken, type BetterAuthReactClient } from "@freecorps/ember-auth/react";
import { Component, createElement, useCallback, useEffect, type ReactNode } from "react";
import { Authenticated, ConvexProviderWithAuth, useConvexAuth } from "../auth.ts";
import type { AuthTokenFetcher } from "../client.ts";
import { useQuery } from "../hooks.ts";
import type { CallableHere, EmptyObject, FunctionReference } from "../types.ts";

/** Better Auth's React client (`createAuthClient` of `better-auth/react`), with or without `convexClient()`. */
export type AuthClient = BetterAuthReactClient & { getSession(...args: never[]): Promise<unknown> };

/** `ConvexProviderWithAuth` for whoever is signed in to `authClient`. `initialToken`: what `getToken()` gave the page. */
export function ConvexBetterAuthProvider({
  children,
  client,
  authClient,
  initialToken,
}: {
  children: ReactNode;
  client: { setAuth(fetchToken: AuthTokenFetcher): void; clearAuth(): void };
  authClient: AuthClient;
  initialToken?: string | null | undefined;
}): ReactNode {
  const useAuth = () => {
    const { isLoading, isAuthenticated, fetchToken } = useBetterAuthToken(authClient, initialToken);
    const fetchAccessToken = useCallback(({ forceRefreshToken }: { forceRefreshToken: boolean }) => fetchToken({ fresh: forceRefreshToken }), [fetchToken]);
    return { isLoading, isAuthenticated, fetchAccessToken };
  };
  return createElement(ConvexProviderWithAuth, { client, useAuth }, children);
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
