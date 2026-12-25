// Client plugins (`EmberClientOptions.plugins`): a generic, crypto-agnostic hook between the app and the wire. The
// first user is `@freecorps/ember-e2ee/client` (docs/design/e2ee.md §8.3): the app reads and writes plaintext while
// the wire, the pending queue and every cache hold ciphertext. Nothing here knows about encryption.
//
// Where the hooks run:
// - `queryArgs` (sync): the args of a subscription (`watchQuery`, pages of `watchPaginatedQuery`) and of `query()`,
//   before they are keyed and sent. Errors become the query's error.
// - `actionArgs` (sync): the args of an `action()`, before they are sent; a throw rejects the call.
// - `mutationArgs`: called at once with the args of a new `mutation()`, after the client validates them (`validate`
//   checks the args the app passed); a throw rejects the call before anything is queued. `wireArgs` (or a promise of
//   them) is what is sent and stored (`storage`, offline queue); `optimisticArgs` (default: the args the app passed)
//   is what the optimistic update sees, in memory only. The optimistic update applies at once; the mutation is stored
//   and sent when the wire args are ready, in call order (one mutation waits for the one called before it). A
//   rejection rejects the call (nothing was stored nor sent). `confirm` (optional) is called with the wire args when
//   the mutation's turn comes, in the same synchronous section as the store and the send: it returns undefined (they
//   are sent as they are), a promise of new ones (the mutation keeps its place; `confirm` is asked again about
//   those),
//   or throws (the call rejects, nothing stored nor sent). The E2EE plugin re-seals there when a scope rotated.
// - `restoredArgs` (sync): a mutation restored from storage after a restart has only its wire args; this returns the
//   args its optimistic update runs with, or `undefined` to run none.
// - `retry`: a call of this session the server refused on its only send (never a client-side drop: `discarded`,
//   `identity_changed`, `closed`, a plugin's own failure): new app args queue it again, as a new mutation after those
//   queued meanwhile, on the refused call's shard (the E2EE plugin answers a `DocumentExists` on an id it generated with the same fields under a
//   fresh id).
// - `refused` (sync): told of every refusal by the server of a call of this session, before `retry`, also of a call that
//   was sent again (`retry` is not asked about that one).
// - `result`: every value the server hands over: a subscription's snapshot after each `snap`, `patch`, `rowdiff`,
//   `vdiff` (applied to the wire value first, then given here whole), a local/cached value, `query()`, a mutation's
//   and an action's result. May be async: until it resolves the subscription keeps showing what it showed (or
//   loading); a rejection is the subscription's error. Optimistic updates read and write the values it returns.
// - `session`: `signOut` (`setAuth(undefined)`), `authExpired` (a refresh came back for nobody), `identityChanged` (an
//   account switch) and `close` (with the host of the client that closed: drop it).
// - `attach` gives the plugin the host: `refresh()` forgets every value `result` returned and runs it again;
//   `refresh(true)` (a lock) also drops the optimistic args `mutationArgs` returned for pending mutations.
//
// - What JSON does not carry (a `Date`, a `Map`) is refused in what the hooks give, not in what they get: a plugin may write
//   it another way. For a mutation that is in its turn, after its optimistic update ran (it is undone).
//
// Without `plugins` none of this runs: no call, no allocation, the same behavior. The client takes ONE plugin;
// `composePlugins(a, b, ...)` makes one of several (here, so an app with one plugin or none does not ship it).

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
  /** The last word on the wire args, right before they are stored and sent (see the module comment). */
  /** Undefined (`wireArgs` are sent as they are) or a promise of new ones (asked again); a throw drops the call. */
  confirm?(wireArgs: Record<string, unknown>): Promise<Record<string, unknown>> | undefined;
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
  actionArgs?(args: Record<string, unknown>, call: ClientPluginCall): Record<string, unknown>;
  mutationArgs?(args: Record<string, unknown>, call: ClientPluginCall): ClientPluginMutation | Promise<ClientPluginMutation>;
  restoredArgs?(wireArgs: Record<string, unknown>, call: ClientPluginCall): Record<string, unknown> | undefined;
  /**
   * A call of this session's `mutation()` the server refused (`error`, its answer; `mutation.args`: the wire args it
   * was sent with): undefined or a throw (the call rejects with `error`), or a promise of new app args, with which the
   * same call is queued again (through `mutationArgs`, under a new mid, after the mutations queued meanwhile; the
   * caller's promise settles with that one's outcome, or with the promise's rejection). Asked only about a refusal of
   * the call's only send: a call sent again (a reconnect) may be refused because its own earlier attempt committed (a
   * dedup row expired). Never asked about a client-side failure (`discarded`, `identity_changed`, `closed`, a plugin's
   * own error) nor about a mutation restored from storage (no caller waits for it: `onRestoredMutationResult` sees
   * those). The new call is queued only while the client's identity is the one the call was made as (no `setAuth`, no
   * switch of who the token is, meanwhile; else the call rejects with `error`), and not once `discardPending` ran
   * meanwhile (it counts the call and rejects it with `discarded`). What the app sees changes: the optimistic update
   * runs again with the new args (an id the plugin generated is a new one), and the call lands after the mutations
   * queued while it was refused.
   */
  retry?(mutation: { readonly fn: string; readonly shard: string; readonly args: Record<string, unknown> }, error: Error): Promise<Record<string, unknown>> | undefined;
  /** The server refused a call of this session, on its only send or on a later one (`retry` is not asked about the latter). Told before `retry`. */
  refused?(mutation: { readonly fn: string; readonly shard: string; readonly args: Record<string, unknown> }, error: Error): void;
  /**
   * Whether the plugin made `args` (the object `mutation()` was called with) and knows something of that very object.
   * The client queues it as it is; of any other object it queues a copy, since the caller may change it later. (What
   * `retry` gives is always queued as it is.) @internal
   */
  ownsArgs?(args: Record<string, unknown>): boolean;
  /** The value the app sees for `value` (or a promise of it). */
  result?(value: unknown, call: ClientPluginCall): unknown;
  /** `host` is the client the event is about (the one `attach` gave): after `close` it is never used again. */
  session?(event: ClientSessionEvent, host?: ClientPluginHost): void;
}

const isThen = (x: unknown): x is PromiseLike<unknown> => typeof (x as { then?: unknown } | null)?.then === "function";
/** A step of `pipe` (method syntax: its parameter is checked bivariantly, so typed steps fit). */
type Step = { f(x: unknown): unknown }["f"];
/** `fs` applied in turn, each to the previous one's value or to what its promise resolves to. */
const pipe = (v: unknown, fs: Step[]): unknown => fs.reduce<unknown>((x, f) => (isThen(x) ? x.then(f) : f(x)), v);

/**
 * Several plugins as one (`new EmberClient({ plugins: [composePlugins(a, b)] })`): args go through them in order
 * (`a` first: the plugin nearest the app), results and restored args in reverse order; `attach` and `session` reach
 * every one. The first `optimisticArgs` given stays synchronous whatever the later plugins do with the wire args (a
 * plugin whose input is still a promise chains on it), so the optimistic update still runs at once. `confirm` is the
 * one of the last plugin that transformed the args (the nearest the wire: put the E2EE plugin last). A plugin that
 * transforms args after one that answered with a `confirm` fails the call: that check would be lost (never skipped).
 */
/** A `confirm` standing for one known later (composed, nested too): whether there is one. */
const asked = new WeakMap<object, () => boolean>();
/** Whether `k` is (or, a placeholder, stands for) a real `confirm`. */
const real = (k: unknown): boolean => k !== undefined && (asked.get(k as object)?.() ?? true);

export function composePlugins(...ps: ClientPlugin[]): ClientPlugin {
  if (ps.length === 1) return ps[0]!;
  const rev = [...ps].reverse();
  return {
    name: ps.map((p) => p.name).join("+"),
    attach: (h) => ps.forEach((p) => p.attach?.(h)),
    queryArgs: (a, c) => ps.reduce((x, p) => (p.queryArgs ? p.queryArgs(x, c) : x), a),
    actionArgs: (a, c) => ps.reduce((x, p) => (p.actionArgs ? p.actionArgs(x, c) : x), a),
    mutationArgs: (a, c) =>
      pipe(
        { wireArgs: a },
        ps.map((p) => (m: ClientPluginMutation) => {
          if (!p.mutationArgs) return m;
          // Called on `p` (its `this`), like every other hook.
          const f = (x: Record<string, unknown>) => {
            // (Its wire args known: an earlier plugin's answer is too.)
            if (real(m.confirm)) throw new Error(`composePlugins: ${p.name} transforms args after a plugin that confirms them`);
            return p.mutationArgs!(x, c);
          };
          const o = m.optimisticArgs;
          const w = m.wireArgs;
          const r = isThen(w) ? w.then(f) : f(w);
          // (A placeholder of a nested composition kept as it is: it still says whether there is one.)
          if (!isThen(r)) {
            const k = r.confirm;
            return { wireArgs: r.wireArgs, optimisticArgs: o ?? r.optimisticArgs, confirm: k && (asked.has(k) ? k : k.bind(r)) };
          }
          if (!o) return r;
          // Its answer is known once its wire args are (when `confirm` is called): `confirm` stays synchronous.
          let got: ClientPluginMutation | undefined;
          const confirm = (x: Record<string, unknown>) => got?.confirm?.(x);
          asked.set(confirm, () => real(got?.confirm));
          return { wireArgs: r.then((x) => ((got = x), x.wireArgs)), optimisticArgs: o, confirm };
        }),
      ) as ClientPluginMutation | Promise<ClientPluginMutation>,
    // The args `retry` gives go through every plugin again, and it reads the wire args: asked only when ONE plugin
    // transforms mutation args (its input is then the app's args and its output the wire's).
    retry: (m, e) => {
      const t = ps.filter((p) => p.mutationArgs);
      return t.length === 1 ? t[0]!.retry?.(m, e) : undefined;
    },
    // (One that throws hides it from no other.)
    refused: (m, e) =>
      ps.forEach((p) => {
        try {
          p.refused?.(m, e);
        } catch {}
      }),
    ownsArgs: (a) => ps.some((p) => p.ownsArgs?.(a)),
    restoredArgs: (a, c) => rev.reduce<Record<string, unknown> | undefined>((x, p) => (x && p.restoredArgs ? p.restoredArgs(x, c) : x), a),
    result: (v, c) => pipe(v, rev.map((p) => (x: unknown) => (p.result ? p.result(x, c) : x))),
    session: (e, h) => ps.forEach((p) => p.session?.(e, h)),
  };
}
