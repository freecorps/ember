/**
 * `@freecorps/ember-e2ee/react`: the E2EE client in React (docs/design/e2ee.md §8.3, PR 5).
 *
 *   <EmberProvider client={client}>
 *     <E2eeProvider e2ee={e2ee} queryClient={queryClient}>   // queryClient: with @freecorps/ember-react-query
 *       <App />
 *     </E2eeProvider>
 *   </EmberProvider>
 *
 *   const { locked, lock } = useE2ee();
 *   const { policy, status, policyChange } = useE2eePolicy();
 *   const share = useE2eeShare(api.mail.share);              // the app's mutation calling `E2ee.share(ctx, ...)`
 *
 * Queries and mutations stay the usual hooks (`useQuery`, `useMutation`, `emberQuery`...): the plugin decodes and
 * seals under them. With `@freecorps/ember-react-query`, TanStack's cache holds the DECODED values: `queryClient`
 * here (or `syncE2eeQueryCache`) removes every Ember query from it on each lock, so no plaintext stays there once
 * locked (a TanStack persister would write it to disk: do not persist Ember queries of E2EE data).
 */
import { useEmberClient } from "@freecorps/ember-react";
import { createContext, createElement, useCallback, useContext, useEffect, useSyncExternalStore, type ReactNode } from "react";
import type { MutationReference } from "@freecorps/ember-client";
import type { E2eeClient, E2eeClientState, E2eeMeta } from "./client-plugin.ts";
import { e2eeMeta } from "./client-plugin.ts";
import { invalidInput } from "./errors.ts";
import type { GrantRecipient, SignedGrant } from "./grants.ts";
import type { LinkSigner } from "./sigchain.ts";

const E2eeContext = createContext<E2eeClient | null>(null);

/** The part of TanStack's `QueryClient` this needs (structural: no dependency on `@tanstack/query-core`). */
export interface E2eeQueryCache {
  removeQueries(filters: { predicate: (q: { queryKey: readonly unknown[] }) => boolean }): void;
}

const EMBER_KEYS = new Set(["ember", "ember:paginated", "ember:hydration"]);

/** Removes every Ember query (`emberQuery`, `emberPaginatedQuery`, hydration entries) from a TanStack cache. */
export function purgeE2eeQueries(queryClient: E2eeQueryCache): void {
  queryClient.removeQueries({ predicate: (q) => EMBER_KEYS.has(q.queryKey[0] as string) });
}

/**
 * Purges Ember queries from `queryClient` on every lock of `e2ee`, and at once when `e2ee` is already locked (a lock
 * that came while nothing listened left decoded values there). Returns the unsubscribe function.
 */
export function syncE2eeQueryCache(e2ee: E2eeClient, queryClient: E2eeQueryCache): () => void {
  const off = e2ee.onLock(() => purgeE2eeQueries(queryClient));
  if (e2ee.locked) purgeE2eeQueries(queryClient);
  return off;
}

export interface E2eeProviderProps {
  e2ee: E2eeClient;
  /** TanStack's `QueryClient` (with `@freecorps/ember-react-query`): purged of Ember queries on every lock. */
  queryClient?: E2eeQueryCache;
  /** Rendered instead of `children` while locked (an unlock screen). Default: `children`. */
  locked?: ReactNode;
  children?: ReactNode;
}

export function E2eeProvider({ e2ee, queryClient, locked, children }: E2eeProviderProps) {
  useEffect(() => (queryClient ? syncE2eeQueryCache(e2ee, queryClient) : undefined), [e2ee, queryClient]);
  const state = useSyncExternalStore(e2ee.subscribe, e2ee.getState, e2ee.getState);
  return createElement(E2eeContext.Provider, { value: e2ee }, state.locked && locked !== undefined ? locked : children);
}

function useClient(): E2eeClient {
  const c = useContext(E2eeContext);
  // No <E2eeProvider e2ee={...}> above the hook.
  if (!c) throw invalidInput("context", "type");
  return c;
}

/** The E2EE client and its state (re-renders on lock, unlock and org changes). */
export function useE2ee(): E2eeClientState & { e2ee: E2eeClient; lock: () => void } {
  const e2ee = useClient();
  const state = useSyncExternalStore(e2ee.subscribe, e2ee.getState, e2ee.getState);
  const lock = useCallback(() => e2ee.lock(), [e2ee]);
  return { ...state, e2ee, lock };
}

/**
 * The org policy the client enforces (`effectivePolicy`), its status and a pending weakening change: show
 * `policyChange` and let the user confirm it (verify again with `acceptPolicyChange`, then `e2ee.setOrg(v, {
 * confirmed: true })`) before anything goes out in clear.
 */
export function useE2eePolicy(): Pick<E2eeClientState, "policy" | "status" | "policyChange" | "ktStatus" | "locked"> {
  const { policy, status, policyChange, ktStatus, locked } = useE2ee();
  return { policy, status, policyChange, ktStatus, locked };
}

/** The badge of a document from a query (`e2eeMeta`). */
export const useE2eeMeta = (doc: unknown): E2eeMeta | undefined => e2eeMeta(doc);

/**
 * Sharing a document with a grant: `share(doc, { to, signer })` wraps its DEK for `to` locally (`e2ee.share`) and
 * stores the grant with the app's mutation (`ref`, whose handler calls `E2ee.share(ctx, { table, docId, grant })`), run
 * in the document's shard (where the grant is checked and kept).
 */
export function useE2eeShare<M extends MutationReference>(ref: M): (doc: unknown, o: { to: GrantRecipient; signer: LinkSigner; expiresAt?: number; maxAccesses?: number }) => Promise<M["_returnType"]> {
  const e2ee = useClient();
  const client = useEmberClient();
  return useCallback(
    async (doc, o) => {
      const g = await e2ee.share(doc, o);
      const grant: SignedGrant = g.grant;
      return (client.mutation as (r: M, a: unknown, o: { shard: string }) => Promise<M["_returnType"]>)(ref, { table: g.table, docId: g.docId, grant }, { shard: g.shard });
    },
    [e2ee, client, ref],
  );
}
