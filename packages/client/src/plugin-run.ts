// The asynchronous half of a plugin's work (`EmberClientOptions.plugins`, plugins.ts): loaded with `import()` by a
// client given a plugin (at construction, so a mutation made offline later finds it loaded), a chunk of its own in a
// bundler that splits code; never part of the bundle of an app without plugins. The client (client.ts) keeps what
// must be synchronous: a mutation's place in the order, the hook's call and its optimistic args, a refusal's place
// among the calls `discardPending` sees.
import type { PendingMutationRecord } from "./storage.ts";
import type { ClientPlugin, ClientPluginMutation } from "./plugins.ts";

/** The client's pending mutation, as far as this goes. */
interface Call {
  record: { mid: string; args: Record<string, unknown> };
  opt?: Record<string, unknown> | undefined;
  turn?: (() => void) | undefined;
}

/** The client, as far as this goes (its private members: this is its own code, in a chunk of its own). */
interface Host {
  readonly px: ClientPlugin;
  readonly pendingByMid: Map<string, unknown>;
  readonly hydrated: Map<string, unknown>;
  readonly rt: Set<unknown> | undefined;
  readonly identityGen: number;
  overlayCache: unknown;
  recompute(only?: unknown[]): void;
  out(kind: "query", fn: string, shard: string, value: unknown): Promise<unknown>;
  enqueueMutation(ref: unknown, args: Record<string, unknown>, opts: unknown): Promise<unknown>;
}

/**
 * A plugin mutation, after the mutations called before it (`before`), once its wire args are ready (`wire`):
 * `confirm` has the last word, in the same synchronous section as the store and the send (`go`): undefined (these
 * args go), a promise of new ones (asked again about them), or a throw. Nothing goes once the call was dropped; a
 * failure drops it (`fail`); its place in the order is released (`rel`) whatever happened (a throw of `go` included,
 * after `p.turn` was cleared).
 */
export async function seal(c: Host, p: Call, wire: Promise<[Record<string, unknown>, ClientPluginMutation]>, before: Promise<unknown>, rel: () => void, fail: (e: unknown) => void, go: () => void): Promise<void> {
  try {
    await before;
    let [w, m] = await wire;
    // (`confirm` is called on `m`: its `this`.)
    for (let y; c.pendingByMid.get(p.record.mid) === p; w = await y) {
      if ((y = m.confirm?.(w))) continue;
      p.record.args = w;
      // Async optimistic args (not after a lock dropped them): the update runs again with them.
      const o = m.optimisticArgs;
      if (p.opt && o && o !== p.opt) (p.opt = o), (c.overlayCache = null), c.recompute();
      p.turn = undefined;
      go();
      break;
    }
  } catch (e) {
    fail(e);
  }
  rel();
}

/**
 * A plugin's `result` that is a promise (`view`, client.ts; its rejection is handled there at once): its outcome is
 * shown once it settles, while it is still the outcome of the sub's base value (`s.dec` is still `d`; a stale one
 * changes nothing, so its recompute shows the same).
 */
export function decoded(c: Host, s: { dec?: unknown }, d: { v: unknown; err?: unknown }, r: PromiseLike<unknown>, err: (e: unknown) => unknown): void {
  const set = (v: { value: unknown } | null, e?: unknown) => void (s.dec === d && ((d.v = v), (d.err = e)));
  r.then((value) => set({ value }), (e: unknown) => set(null, err(e))).then(() => c.recompute([s]));
}

/** A server's value decoded where nothing subscribes (`hydrate` without a WebSocket): its snapshot, once `result` ran. */
export function hydrated(c: Host, h: { fn: string; shard: string; value: unknown }, key: string, e: { snapshot: unknown }): Promise<void> {
  const snap = (status: string, value?: unknown, error?: unknown) => Object.freeze({ status, value, error, optimistic: false });
  return c.out("query", h.fn, h.shard, h.value).then((v) => snap("success", v), (err: unknown) => snap("error", undefined, err)).then((s) => void (c.hydrated.get(key) === e && (e.snapshot = s)));
}

/**
 * A server's refusal of a plugin mutation `p` on its only send (`settle`; `reject` is its caller's): the plugin's `retry` gives new app args (or
 * undefined, or throws: the call rejects with `e`; a rejection of its promise is the call's), which queue the same
 * call again (a new mutation, its outcome the caller's), only while the client's identity is still the one the call
 * was made as (`ig`: its `identityGen` then, which every `setAuth` and every switch of who the token is moves; else
 * it rejects with `e`) and only if `discardPending` did not take it meanwhile (`c.rt` no longer has the caller's
 * `reject`: rejected with `discarded` already).
 */
export function retry(c: Host, p: { record: PendingMutationRecord; resolve(v: unknown): void }, e: Error, ref: unknown, opts: unknown, reject: (e: unknown) => void, ig: number): void {
  let r: Promise<Record<string, unknown>> | undefined;
  try {
    r = c.px.retry?.(p.record, e);
  } catch {}
  const end = (x?: Record<string, unknown>) => void (c.rt?.delete(reject) && (x && ig === c.identityGen ? c.enqueueMutation(ref, x, opts).then(p.resolve, reject) : reject(e)));
  if (r) r.then(end, (f: unknown) => void (c.rt?.delete(reject) && reject(f)));
  else end();
}
