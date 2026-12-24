// `ConvexProviderWithAuth` and `useConvexAuth` (convex 1.52.0). Internal: `/react` exports them.
import { createContext, createElement, Fragment, useContext, useEffect, useInsertionEffect, useMemo, useRef, useState, type ReactNode } from "react";
import type { AuthTokenFetcher, ConvexReactClient } from "./client.ts";
import { ConvexProvider } from "./hooks.ts";

export type ConvexAuthState = {
  /** The auth provider or the token is still on its way. */
  isLoading: boolean;
  /** The client has a token, and every call goes out with it. README, "Differences": the server may not have seen it. */
  isAuthenticated: boolean;
  /** The server refused the token as expired, and a new one is on its way. */
  isRefreshing: boolean;
};
type Client = {
  setAuth(fetchToken: AuthTokenFetcher, onChange: (isAuthenticated: boolean) => void, onRefreshChange?: (isRefreshing: boolean) => void): void;
  clearAuth(): void;
};

const ConvexAuthContext = createContext<ConvexAuthState | undefined>(undefined);

export function useConvexAuth(): ConvexAuthState {
  const state = useContext(ConvexAuthContext);
  if (!state) throw new Error("Could not find `ConvexProviderWithAuth` as an ancestor component.");
  return state;
}

/** `useAuth` is the auth provider's hook: whether someone is signed in, and a function that gives the token. */
export function ConvexProviderWithAuth({
  children,
  client,
  useAuth,
}: {
  children?: ReactNode;
  client: Client;
  useAuth: () => { isLoading: boolean; isAuthenticated: boolean; fetchAccessToken: (args: { forceRefreshToken: boolean }) => Promise<string | null> };
}): ReactNode {
  const { isLoading: providerLoading, isAuthenticated: providerSignedIn, fetchAccessToken } = useAuth();
  /** What the client said of the provider's token; null: nothing yet. */
  const [confirmed, setConfirmed] = useState<boolean | null>(null);
  const [refreshing, setRefreshing] = useState(false);
  // What the provider says now goes first, in this very render.
  const known = providerLoading ? null : providerSignedIn ? confirmed : false;
  if (known !== confirmed) {
    setConfirmed(known);
    setRefreshing(false);
  }
  const isAuthenticated = providerSignedIn && known === true;
  const isLoading = known === null;
  const isRefreshing = refreshing && isAuthenticated;
  const state = useMemo(() => ({ isLoading, isAuthenticated, isRefreshing }), [isLoading, isAuthenticated, isRefreshing]);

  const signIn = () => {
    if (!providerSignedIn) return;
    let current = true;
    const mine =
      <T>(set: (x: T) => void) =>
      (x: T) =>
        current && set(x);
    client.setAuth(fetchAccessToken, mine(setConfirmed), mine(setRefreshing));
    return () => {
      current = false;
    };
  };
  const signOut = () => {
    if (!providerSignedIn) return;
    return () => {
      // Another `fetchAccessToken` takes the place of this one in `signIn`: the same user's values stay on the screen.
      if (now.current !== client) client.clearAuth();
      // Loading again: another `fetchAccessToken` is another sign-in (an org switch), unless the provider says signed out.
      setConfirmed(null);
      setRefreshing(false);
    };
  };
  /** The client that this render signs in, once it is on the screen; none when the provider left it. */
  const now = useRef<Client | null>(null);
  useInsertionEffect(() => void (now.current = providerSignedIn ? client : null));
  const deps = [providerSignedIn, fetchAccessToken, providerLoading, client];
  return createElement(
    ConvexAuthContext.Provider,
    { value: state },
    createElement(Effect, { run: () => () => void (now.current = null), deps: [] }),
    // Effects run in order: signed in before the children subscribe, signed out after they unsubscribed.
    createElement(Effect, { run: signIn, deps }),
    createElement(ConvexProvider, { client: client as ConvexReactClient }, children),
    createElement(Effect, { run: signOut, deps }),
  );
}

/** An effect with a place among the children: effects run in their order. */
export function Effect({ run, deps }: { run: () => (() => void) | void; deps: unknown[] }) {
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(run, deps);
  return null;
}

type Children = { children?: ReactNode };
const show = (children: ReactNode, when: boolean) => (when ? createElement(Fragment, null, children) : null);
export const Authenticated = ({ children }: Children): ReactNode => show(children, useConvexAuth().isAuthenticated);
export const Unauthenticated = ({ children }: Children): ReactNode => {
  const { isLoading, isAuthenticated } = useConvexAuth();
  return show(children, !isLoading && !isAuthenticated);
};
export const AuthLoading = ({ children }: Children): ReactNode => show(children, useConvexAuth().isLoading);
/** Shown with `Authenticated`, not in its place. */
export const AuthRefreshing = ({ children }: Children): ReactNode => show(children, useConvexAuth().isRefreshing);
