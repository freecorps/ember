// The asynchronous half of a plugin's work (`EmberClientOptions.plugins`, plugins.ts): loaded with `import()` by a
// client given a plugin (at construction, so a mutation made offline later finds it loaded), a chunk of its own in a
// bundler that splits code; never part of the bundle of an app without plugins. The client (client.ts) keeps what
// must be synchronous: a mutation's place in the order, the hook's call and its optimistic args, a refusal's place
// among the calls `discardPending` sees.
import type { PendingMutationRecord } from "./storage.ts";
import type { ClientPlugin, ClientPluginMutation } from "./plugins.ts";

/** The client's pending mutation, as far as this goes. */
interface Call {
  record: PendingMutationRecord;
  opt?: Record<string, unknown> | undefined;
  turn?: (() => void) | undefined;
  /** `identityGen` when its `mut` first went out as the client's current token (false: as someone it no longer was, or sent again). */
  ig?: number | false | undefined;
  resolve(v: unknown): void;
  reject(e: unknown, server?: boolean): void;
}

/** The client, as far as this goes (its private members: this is its own code, in a chunk of its own). */
interface Host {
  readonly px: ClientPlugin;
  readonly pendingByMid: Map<string, unknown>;
  readonly hydrated: Map<string, unknown>;
  rt: Set<(e: unknown) => void> | undefined;
  readonly identityGen: number;
  overlayCache: unknown;
  recompute(only?: unknown[]): void;
  out(kind: "query", fn: string, shard: string, value: unknown): Promise<unknown>;
  enqueueMutation(ref: unknown, args: Record<string, unknown>, opts: unknown): Promise<unknown>;
}

/**
 * A plugin mutation, after the mutations called before it (`before`), once its wire args are ready (`wire`):
 * `confirm` has the last word, in the same synchronous section as the store and the send (`put`, `send`): undefined (these
 * args go), a promise of new ones (asked again about them), or a throw. Nothing goes once the call was dropped; a
 * failure drops it (`fail`); its place in the order is released (`p.turn`, kept here) whatever happened (a throw of `put` or `send` included,
 * after `p.turn` was cleared). From its send on, a server's refusal of its only send goes through `retry` (`ref` and
 * `opts`: the call's, to queue it again).
 */
const args = (w: unknown): Record<string, unknown> => {
  if (typeof w !== "object" || w === null) throw new Error("ClientPlugin.confirm: a promise must resolve to the new args");
  return w as Record<string, unknown>;
};

export async function seal(c: Host, p: Call, wire: Promise<[Record<string, unknown>, ClientPluginMutation]>, before: Promise<unknown>, fail: (e: unknown) => void, put: () => void, send: () => void, ref: unknown, opts: unknown): Promise<void> {
  const rel = p.turn!;
  try {
    await before;
    let [w, m] = await wire;
    // (`confirm` is called on `m`: its `this`.)
    // A promise from `confirm` must bring the new args: anything else drops the call (never sends `undefined` args).
    for (let y; c.pendingByMid.get(p.record.mid) === p; w = args(await y)) {
      if ((y = m.confirm?.(w))) continue;
      p.record.args = w;
      // Async optimistic args (not after a lock dropped them): the update runs again with them.
      const o = m.optimisticArgs;
      if (p.opt && o && o !== p.opt) (p.opt = o), (c.overlayCache = null), c.recompute();
      p.turn = undefined;
      const reject = p.reject;
      p.reject = (e, server) => (server ? retry(c, p, e as Error, ref, opts, reject) : reject(e));
      put();
      send();
      break;
    }
  } catch (e) {
    fail(e);
  }
  rel();
}

/** A server's value decoded where nothing subscribes (`hydrate` without a WebSocket): its snapshot, once `result` ran. */
export function hydrated(c: Host, h: { fn: string; shard: string; value: unknown }, key: string, e: { snapshot: unknown }): Promise<void> {
  const snap = (status: string, value?: unknown, error?: unknown) => Object.freeze({ status, value, error, optimistic: false });
  return c.out("query", h.fn, h.shard, h.value).then((v) => snap("success", v), (err: unknown) => snap("error", undefined, err)).then((s) => void (c.hydrated.get(key) === e && (e.snapshot = s)));
}

/**
 * A server's refusal of a plugin mutation `p` (`settle`; `reject` is its caller's). Only of its only send, made as the
 * client's current token (`p.ig` a number: its `identityGen` then, which every `setAuth` and every switch of who the
 * token is moves); else it rejects with `e`, the plugin not asked. The plugin's `retry` gives new app args (or
 * undefined, or throws: the call rejects with `e`; a rejection of its promise is the call's; anything that is not a
 * promise counts as its value), which queue the same call again (a new mutation, its outcome the caller's) on the
 * refused call's shard (never routed again: a token claim that moved meanwhile, or a routing arg the plugin changed,
 * does not send it elsewhere), only
 * while the client's identity is still the one the call was sent as (else it rejects with `e`) and only if
 * `discardPending` or `close` did not take it meanwhile (in flight in `c.rt` until then: rejected with `discarded`
 * or `closed` there, its outcome ignored).
 */
function retry(c: Host, p: Call, e: Error, ref: unknown, opts: unknown, reject: (e: unknown) => void): void {
  const ig = p.ig;
  // Sent again (the refusal may be of its own earlier attempt), or sent as someone the client no longer was: not asked.
  if (typeof ig != "number") return reject(e);
  // In flight: `discardPending` and `close` reject it through `k` (out of `c.rt` then: whatever comes later is ignored).
  const k = (f: unknown) => void (c.rt?.delete(k) && reject(f));
  (c.rt ??= new Set()).add(k);
  let r: Promise<Record<string, unknown>> | undefined;
  try {
    r = c.px.retry?.(p.record, e);
  } catch {}
  const end = (x?: Record<string, unknown>) => void (x && ig === c.identityGen ? c.rt?.delete(k) && c.enqueueMutation(ref, x, { ...(opts as object), shard: p.record.shard }).then(p.resolve, reject) : k(e));
  if (r) Promise.resolve(r).then(end, k);
  else end();
}
