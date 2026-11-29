// Client plugins (`EmberClientOptions.plugins`): a generic, crypto-agnostic hook between the app and the wire. The
// first user is `@freecorps/ember-e2ee/client` (docs/design/e2ee.md §8.3): the app reads and writes plaintext while
// the wire, the pending queue and every cache hold ciphertext. Nothing here knows about encryption.
//
// Where the hooks run:
// - `queryArgs` (sync): the args of a subscription (`watchQuery`, pages of `watchPaginatedQuery`) and of `query()`,
//   before they are keyed and sent. Errors become the query's error.
// - `mutationArgs`: called at once with the args of a new `mutation()`, after the client validates them (`validate`
//   checks the args the app passed); a throw rejects the call before anything is queued. `wireArgs` (or a promise of
//   them) is what is sent and stored (`storage`, offline queue); `optimisticArgs` (default: the args the app passed)
//   is what the optimistic update sees, in memory only. The optimistic update applies at once; the mutation is stored
//   and sent when the wire args are ready, in call order (one mutation waits for the one called before it). A
//   rejection rejects the call (nothing was stored nor sent).
// - `restoredArgs` (sync): a mutation restored from storage after a restart has only its wire args; this returns the
//   args its optimistic update runs with, or `undefined` to run none.
// - `result`: every value the server hands over: a subscription's snapshot after each `snap`, `patch`, `rowdiff`,
//   `vdiff` (applied to the wire value first, then given here whole), a local/cached value, `query()`, a mutation's
//   and an action's result. May be async: until it resolves the subscription keeps showing what it showed (or
//   loading); a rejection is the subscription's error. Optimistic updates read and write the values it returns.
// - `session`: `signOut` (`setAuth(undefined)`), `authExpired` (a refresh came back for nobody), `identityChanged` (an
//   account switch) and `close`.
// - `attach` gives the plugin the host: `refresh()` forgets every value `result` returned and runs it again;
//   `refresh(true)` (a lock) also drops the optimistic args `mutationArgs` returned for pending mutations.
//
// Without `plugins` none of this runs: no call, no allocation, the same behavior.

/** What a hook is told about the call it transforms. */
export interface ClientPluginCall {
  readonly kind: "query" | "mutation" | "action";
  /** The function name (`module:export`). */
  readonly fn: string;
  readonly shard: string;
}

/**
 * `mutationArgs`' answer: the args sent and stored (or a promise of them: `optimisticArgs` given synchronously then
 * applies at once), and those the optimistic update runs with.
 */
export interface ClientPluginMutation {
  wireArgs: Record<string, unknown> | Promise<Record<string, unknown>>;
  optimisticArgs?: Record<string, unknown>;
}

export type ClientSessionEvent = "signOut" | "authExpired" | "identityChanged" | "close";

/** What a plugin can ask of the client it is attached to. */
export interface ClientPluginHost {
  /**
   * Runs `result` again for every value shown (now). `lock`: also drops the optimistic args `mutationArgs` returned
   * for pending mutations (their optimistic updates stop running; the mutations are still sent).
   */
  refresh(lock?: boolean): void;
}

export interface ClientPlugin {
  readonly name: string;
  attach?(host: ClientPluginHost): void;
  queryArgs?(args: Record<string, unknown>, call: ClientPluginCall): Record<string, unknown>;
  mutationArgs?(args: Record<string, unknown>, call: ClientPluginCall): ClientPluginMutation | Promise<ClientPluginMutation>;
  restoredArgs?(wireArgs: Record<string, unknown>, call: ClientPluginCall): Record<string, unknown> | undefined;
  /** The value the app sees for `value` (or a promise of it). */
  result?(value: unknown, call: ClientPluginCall): unknown;
  session?(event: ClientSessionEvent): void;
}
