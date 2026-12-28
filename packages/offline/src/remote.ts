// A `StorageAdapter` across a message boundary: the main thread ⇄ the Worker that owns an OPFS database
// (opfs.ts), and follower tabs ⇄ the leader tab (tabs.ts). One small request/response protocol over anything with
// `postMessage` + `message` events (Worker, worker global scope, MessagePort, BroadcastChannel); values cross by
// structured clone (bigint and Uint8Array included).
//
//   → { ember: "offline/1", k: "req", id, from, to, op, a, r?, l? }  a call (to: the serving address; r, l: see below)
//   ← { ember: "offline/1", k: "res", id, to, ok, v | e }            its answer (to: the caller)
//   ← { ember: "offline/1", k: "watch", to, wid, r | e }             a watched local result (watchQueryLocally)
//   ← { ember: "offline/1", k: "leader", from, f?, l? }              a new server took over: resend in-flight calls
//   → { ember: "offline/1", k: "bye", from }                         the caller is gone, or sends all again: drop its watches
//   ← { ember: "offline/1", k: "saved", p, d }                       records the server's storage made durable / dropped
//   ↔ { ember: "offline/1", k: "batch", m: [msg, ...] }              several of the above, in order (feature "batch")
//
// Operations: load (+ the server's `sync` specs and `features`), getClientId, setClientId, loadPending, putPending,
// removePending, hasPending, applyPatch, applyDiff, runQueryLocally, setIdentity, flush, clear, close, watch / unwatch.
//
// Diffs (feature "diff", in `load`'s answer and in `leader.f`): a value crosses the boundary once per query; after
// that `applyDiff [update without value, diff, baseSeq, seq]` carries a `RowDiff`/`ValueDiff` against the last value
// this caller sent for the same query (`seq` numbers them, per caller and query): O(k) rows structured-cloned per
// patch instead of O(n). The client keeps unchanged rows by identity, so the caller finds them with pointer checks
// (diff.ts). A server that does not hold that base (another leader, a restart, an older version) answers the error
// code `ember_offline_base` (an older one: unknown operation): the caller resends the whole value. Resent calls (a
// new leader) always carry whole values. Servers without the feature only ever get `applyPatch [update]`. The
// caller's order holds across that retry: after a refused diff the server holds every later call of that caller
// until the whole value comes back (`r`: the id of the refused call), runs it, then the held ones in order — so an
// unawaited `clear()` sent after the diff never runs before the value it followed.
//
// Whom a call is for: calls and a new leader's announcement may cross, and a new leader may also find calls in its line
// that the one before has answered. So every server has a name (`l`, in `load`'s answer and in its announcement), a call
// says which one its caller knows (`""`: none), and a server refuses what is for another one, with its own name
// (`ember_offline_server`). A caller that hears of a new server says `bye`, which drops what the server held for it, and
// sends again, in order, all that has no answer: the refusals then name ids that it gave up. (Run here too, a call would run
// twice, or after what undid it; and a diff refused here would be one that nobody sends again, with all the later calls of
// that caller held behind it.) A caller that missed the announcement, or knows no server yet, still waits for the id: it
// takes the name from the refusal and does the same. Without a name only what changes nothing runs (`load` first of all).
// Refused more than four times with no answer in between, a caller says nothing of servers until the next one it hears of,
// and a call that says nothing runs: two servers at once, which the leader's lock rules out, cannot send a caller to and
// fro for ever. A caller of an older version says nothing either, nor `bye` before it sends again: a changed value of it that
// crosses the announcement leaves its later calls without an answer until the next announcement, as before.
//
// A value of such a caller says so to the storage (`older`), which does not store it: versions up to 0.12.2 could take one
// person's value for the next one's, and nothing in it tells. That tab has it on its screen; loaded again, it stores.
//
// Batches (feature "batch"): what one side posts in the same task goes as one message (a microtask later), so a server
// frame that changes 20 queries crosses the boundary once each way instead of 20 times. A caller sends its calls in
// batches once the server says it takes them (`load`, `leader.f`); a caller marks its calls `b: 1` (it takes batches),
// and the server batches only what goes to such callers. Calls in a batch keep their order (the server runs them as
// if they had come one by one). A new server drops what was still waiting to go to the old one: the calls in flight
// are resent anyway.
//
// Watch diffs: a caller asks for them (`watch [wid, req, { g, diff: true }]`); then a result after the first goes as
// `{ r: result without value, d: diff }`, a `RowDiff`/`ValueDiff` against the last value sent for that watch (found by
// identity: a store's re-run returns the rows it read before as the same objects), O(k) rows per change. `g` numbers
// each (re-)establishment of a watch: results of an earlier one are ignored; a diff the caller cannot apply makes it
// establish the watch again (a whole value first).
//
// Saved notices: a server whose storage reports what it made durable (`OfflineStore.onSaved`) broadcasts them; a
// caller then does not hand over a value the storage already holds (another tab stored the same version for the same
// identity with the same value fingerprint, still fresh, or a newer version), nor resend such a call to the next
// leader — except while its own `clear()` is on its way (the notices describe what that clear is about to drop).
//
// An operation may run twice (results are keyed by query, the pending queue by `mid`, metadata by key), so a client
// resends whatever is still in flight when a new server announces itself — in its order, for a call that runs again
// after a later one undoes that (a value stored before a `clear`), which is also why an answered write settles the older
// ones that it replaces (`replaced`); each call under a new `id`, so only the server it was last sent to can settle it. A
// stopped server (a leader leaving) answers nothing more: what it was still running is resent to the next one rather than
// failed with an error it got while closing.

import { applyAnyDiff, type RowDiff, type ValueDiff } from "@freecorps/ember-values";
import { hasFingerprint, recordKey, UNKNOWN_OWNER, updateOwner, type SavedNotice, type ServedUpdate } from "./backend.ts";
import { identityDiff } from "./diff.ts";
import {
  getFunctionName,
  type LocalIdentity,
  type LocalQueryRequest,
  type LocalQueryResult,
  type PendingMutationRecord,
  type PendingStorage,
  type QueryUpdate,
  type StorageAdapter,
  type SyncSpec,
} from "@freecorps/ember-client";

/** Anything that carries messages both ways (Worker, `self` in a worker, MessagePort, BroadcastChannel). */
export interface Endpoint {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
}

/**
 * What can be served: a StorageAdapter, optionally with `watchQueryLocally`, `clear` and `onSaved` (OfflineStore has
 * all three).
 */
export type ServableStorage = StorageAdapter & { clear?(): Promise<void>; onSaved?(listener: (n: SavedNotice) => void): () => void };

type Op =
  | "load"
  | "getClientId"
  | "setClientId"
  | "loadPending"
  | "putPending"
  | "removePending"
  | "hasPending"
  | "applyPatch"
  | "applyDiff"
  | "runQueryLocally"
  | "setIdentity"
  | "flush"
  | "clear"
  | "close"
  | "watch"
  | "unwatch";

const TAG = "offline/1";
type ErrJson = { name: string; message: string; code?: string };
/** `b: 1`: the caller takes batches (and watch diffs when it asks for them). `l`: the server it is for (`""`: its caller knows none; absent: any). */
type Req = { ember: typeof TAG; k: "req"; id: number; from: string; to: string; op: Op; a: unknown[]; r?: number; b?: 1; l?: string };
/** `l`: the server that refused the call (`ember_offline_server`). */
type Res = { ember: typeof TAG; k: "res"; id: number; to: string; ok: boolean; v?: unknown; e?: ErrJson; l?: string };
/** `d`: a diff against the last value sent for this watch (`r` then has no value); `g`: the establishment it is for. */
type WatchMsg = { ember: typeof TAG; k: "watch"; to: string; wid: number; r?: LocalQueryResult | Omit<LocalQueryResult, "value"> | null; e?: ErrJson; d?: RowDiff | ValueDiff; g?: number };
type Batch = { ember: typeof TAG; k: "batch"; m: Msg[] };
/** What a caller asks of a watch (third argument of `watch`). */
type WatchOpts = { g?: number; diff?: boolean };
type Leader = { ember: typeof TAG; k: "leader"; from: string; f?: string[]; l?: string };
type Bye = { ember: typeof TAG; k: "bye"; from: string };
type Saved = { ember: typeof TAG; k: "saved"; p: SavedNotice["put"]; d: string[] };
type Msg = Req | Res | WatchMsg | Leader | Bye | Saved | Batch;

/** What this side of the protocol speaks beyond the original (`load` answer, `leader.f`). */
const FEATURES = ["diff", "batch"];
const NONE: unique symbol = Symbol("none");
/** The error a server answers to `applyDiff` when it does not hold the caller's base: resend the whole value. */
const NO_BASE = "ember_offline_base";
/** The error a server answers to a call that is for another one. */
const OTHER_SERVER = "ember_offline_server";
/** What a server runs for a caller that knows no server yet: it changes nothing, so it may run twice, or late. */
const READS: ReadonlySet<Op> = new Set<Op>(["load", "getClientId", "loadPending", "hasPending", "runQueryLocally", "watch", "unwatch", "flush"]);
/** Refused more often in a row, a caller says nothing of servers any more: its calls run at whoever reads them. */
const MAX_MISDIRECTED = 4;
/** Bases kept per caller (and per peer on the server): the queries patched most recently. */
const MAX_BASES = 256;
const MAX_SAVED = 4000;

/** Sets `k` as the newest entry, dropping the oldest past `max`. */
function remember<V>(m: Map<string, V>, k: string, v: V, max: number): void {
  m.delete(k);
  m.set(k, v);
  if (m.size > max) m.delete(m.keys().next().value!);
}
const keyOf = (u: QueryUpdate) => recordKey(u.shard, u.fn, u.argsJson);

const isMsg = (x: unknown): x is Msg => typeof x === "object" && x !== null && (x as Msg).ember === TAG;
const toErr = (e: unknown): ErrJson => {
  const x = e as { name?: string; message?: string; code?: unknown };
  return { name: String(x?.name ?? "Error"), message: String(x?.message ?? e), ...(typeof x?.code === "string" ? { code: x.code } : {}) };
};
const fromErr = (e: ErrJson): Error => Object.assign(new Error(e.message), { name: e.name, ...(e.code ? { code: e.code } : {}) });

export const randomId = (): string =>
  typeof crypto !== "undefined" && crypto.randomUUID ? crypto.randomUUID() : `${Date.now().toString(36)}${Math.random().toString(36).slice(2)}`;

/** `sync` specs as plain data (function references are proxies: not cloneable). */
const plainSync = (s: readonly SyncSpec[] | undefined): SyncSpec[] =>
  (s ?? []).map((x) => ({ query: getFunctionName(x.query), ...(x.args ? { args: x.args } : {}), ...(x.shard !== undefined ? { shard: x.shard } : {}) }));

/** Calls `op` on an adapter (the serving side of the protocol, also used to re-run calls locally). */
export async function invoke(s: ServableStorage, op: Op, a: unknown[]): Promise<unknown> {
  switch (op) {
    case "load":
      return { ...((await s.load()) ?? {}), sync: plainSync(s.sync), features: FEATURES };
    case "getClientId":
      return await s.persistPending.getClientId();
    case "setClientId":
      return void (await s.persistPending.setClientId(a[0] as string));
    case "loadPending":
      return await s.persistPending.load();
    case "putPending":
      return void (await s.persistPending.put(a[0] as PendingMutationRecord));
    case "removePending":
      return void (await s.persistPending.remove(a[0] as string));
    case "hasPending":
      return (await s.persistPending.has?.(a[0] as string[])) ?? a[0];
    case "applyPatch":
      return void (await s.applyPatch(a[0] as QueryUpdate));
    case "runQueryLocally":
      return (await s.runQueryLocally(a[0] as LocalQueryRequest)) ?? null;
    case "setIdentity":
      return void (await s.setIdentity?.(a[0] as LocalIdentity | null));
    case "flush":
      return void (await s.flush?.());
    case "clear":
      return void (await s.clear?.());
    case "close":
      return void (await s.close?.());
    default:
      throw new Error(`offline storage: unknown operation ${op}`);
  }
}

export interface ServeOptions {
  /** The address requests must be sent to (default `"*"`: any). */
  address?: string;
  /** First message from a caller (tabs.ts watches its liveness). */
  onPeer?(peer: string): void;
}

export interface Served {
  /** Announce this server (callers resend what is in flight). */
  announce(from: string): void;
  /** Forget a caller's watches (it is gone). */
  dropPeer(peer: string): void;
  stop(): void;
}

/** Serves an adapter on an endpoint: answers calls addressed to it, streams watched results. */
export function serveStorage(storage: ServableStorage, endpoint: Endpoint, options: ServeOptions = {}): Served {
  const address = options.address ?? "*";
  /** This server, and no other one of the same tab before or after it. */
  const name = Math.random().toString(36).slice(2, 10);
  // Once stopped (a leader leaving), calls still running here are not answered: their callers resend them to the
  // next server (in order: a call may run twice), instead of settling with an error this server got while closing.
  let stopped = false;
  const peers = new Set<string>();
  const watches = new Map<string, Map<number, () => void>>();
  /** peer → query key → the last value it sent (what its next `applyDiff` applies to). */
  const bases = new Map<string, Map<string, { seq: number; value: unknown }>>();
  /** Callers that take batches (their calls carry `b: 1`). */
  const batchPeers = new Set<string>();
  let outbox: Msg[] = [];
  let flushing = false;
  const flush = () => {
    flushing = false;
    const q = outbox;
    outbox = [];
    if (stopped || !q.length) return;
    endpoint.postMessage(q.length === 1 ? q[0] : ({ ember: TAG, k: "batch", m: q } satisfies Batch));
  };
  /** Answers and watch results for batch-taking callers wait a microtask, to go together; anything else goes after them. */
  const post = (m: Msg) => {
    if (stopped) return;
    if ((m.k === "res" || m.k === "watch") && batchPeers.has(m.to)) {
      outbox.push(m);
      if (!flushing) {
        flushing = true;
        queueMicrotask(flush);
      }
      return;
    }
    if (outbox.length) flush();
    endpoint.postMessage(m);
  };
  const basesOf = (peer: string) => {
    let b = bases.get(peer);
    if (!b) bases.set(peer, (b = new Map()));
    return b;
  };
  /** The update a call carries, whole (recording it as the peer's base). Throws `NO_BASE` for a diff without one. */
  const updateOf = (peer: string, op: "applyPatch" | "applyDiff", a: unknown[]): QueryUpdate => {
    const mine = basesOf(peer);
    if (op === "applyPatch") {
      const u = a[0] as QueryUpdate;
      if (typeof a[1] === "number") remember(mine, keyOf(u), { seq: a[1], value: u.value }, MAX_BASES);
      return u;
    }
    const [rest, diff, baseSeq, seq] = a as [Omit<QueryUpdate, "value">, RowDiff | ValueDiff, number, number];
    const key = recordKey(rest.shard, rest.fn, rest.argsJson);
    const base = mine.get(key);
    let value: unknown;
    try {
      if (!base || base.seq !== baseSeq) throw new Error("no base");
      value = applyAnyDiff(base.value, diff);
    } catch {
      mine.delete(key);
      throw Object.assign(new Error("offline storage: no base value for this diff"), { code: NO_BASE });
    }
    remember(mine, key, { seq, value }, MAX_BASES);
    return { ...rest, value } as QueryUpdate;
  };
  // What the storage made durable, for every caller (they skip handing it over again).
  const stopSaved = storage.onSaved?.((n) => post({ ember: TAG, k: "saved", p: n.put, d: n.drop }));
  const watchesOf = (peer: string) => {
    let w = watches.get(peer);
    if (!w) watches.set(peer, (w = new Map()));
    return w;
  };
  /** peer → the diff refused for lack of a base, and the calls that came after it (held until its retry). */
  const blocked = new Map<string, { failed: number; held: Req[] }>();
  /** Callers that have named a server: newer than 0.12.2. (Kept past a `bye`: refused too often, one stops naming them.) */
  const naming = new Set<string>();
  const dropPeer = (peer: string) => {
    for (const off of watches.get(peer)?.values() ?? []) off();
    watches.delete(peer);
    bases.delete(peer);
    blocked.delete(peer);
    batchPeers.delete(peer);
    peers.delete(peer);
  };
  const listener = (ev: { data: unknown }) => {
    const m = ev.data;
    if (!isMsg(m)) return;
    if (m.k === "batch") {
      for (const x of Array.isArray(m.m) ? m.m : []) listener({ data: x });
      return;
    }
    if (m.k === "bye") return dropPeer(m.from);
    if (m.k !== "req" || (address !== "*" && m.to !== address)) return;
    if (m.l !== undefined && m.l !== name && (m.l || !READS.has(m.op)))
      return post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: false, e: { name: "Error", message: "offline storage: a call for another server", code: OTHER_SERVER }, l: name });
    if (m.b === 1) batchPeers.add(m.from);
    if (m.l !== undefined) naming.add(m.from);
    if (!peers.has(m.from)) {
      peers.add(m.from);
      options.onPeer?.(m.from);
    }
    const b = blocked.get(m.from);
    if (!b) return handle(m);
    // After a refused diff: nothing of that caller runs before the whole value it is resending.
    if (m.r !== b.failed) {
      b.held.push(m);
      return;
    }
    blocked.delete(m.from);
    handle(m);
    for (let i = 0; i < b.held.length; i++) {
      const again = blocked.get(m.from);
      if (again) {
        // Another diff of the held ones was refused: the rest waits for that retry, still in order.
        again.held.push(...b.held.slice(i));
        return;
      }
      handle(b.held[i]!);
    }
  };
  const handle = (m: Req) => {
    if (m.op === "watch") {
      const [wid, req, opts] = m.a as [number, LocalQueryRequest, WatchOpts | undefined];
      const mine = watchesOf(m.from);
      mine.get(wid)?.();
      const g = typeof opts?.g === "number" ? { g: opts.g } : {};
      const diffs = opts?.diff === true;
      /** The last value sent (what the next diff applies to). */
      let last: unknown = NONE;
      const send = (r: LocalQueryResult | undefined) => {
        if (r && diffs && last !== NONE) {
          let d: RowDiff | ValueDiff | null = null;
          try {
            d = identityDiff(last, r.value);
          } catch {
            d = null;
          }
          if (d) {
            last = r.value;
            const { value: _value, ...meta } = r;
            return post({ ember: TAG, k: "watch", to: m.from, wid, r: meta, d, ...g });
          }
        }
        last = r ? r.value : NONE;
        post({ ember: TAG, k: "watch", to: m.from, wid, r: r ?? null, ...g });
      };
      const fail = (e: Error) => {
        last = NONE;
        post({ ember: TAG, k: "watch", to: m.from, wid, e: toErr(e), ...g });
      };
      if (storage.watchQueryLocally) mine.set(wid, storage.watchQueryLocally(req, send, fail));
      else {
        // One-shot fallback for adapters without watches.
        Promise.resolve(storage.runQueryLocally(req)).then(send, fail);
        mine.set(wid, () => {});
      }
      return post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: true });
    }
    if (m.op === "unwatch") {
      const mine = watchesOf(m.from);
      mine.get(m.a[0] as number)?.();
      mine.delete(m.a[0] as number);
      return post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: true });
    }
    if (m.op === "applyPatch" || m.op === "applyDiff") {
      // The base is recorded as the call arrives (calls arrive in the caller's order), before the storage runs it.
      let u: QueryUpdate;
      try {
        u = updateOf(m.from, m.op, m.a);
      } catch (e) {
        if ((e as { code?: unknown }).code === NO_BASE) blocked.set(m.from, { failed: m.id, held: [] });
        return post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: false, e: toErr(e) });
      }
      invoke(storage, "applyPatch", [naming.has(m.from) ? u : ({ ...u, older: true } satisfies ServedUpdate)]).then(
        () => post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: true }),
        (e) => post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: false, e: toErr(e) }),
      );
      return;
    }
    invoke(storage, m.op, m.a).then(
      (v) => post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: true, v: m.op === "load" ? { ...(v as object), server: name } : v }),
      (e) => post({ ember: TAG, k: "res", id: m.id, to: m.from, ok: false, e: toErr(e) }),
    );
  };
  endpoint.addEventListener("message", listener);
  return {
    announce: (from) => post({ ember: TAG, k: "leader", from, f: FEATURES, l: name }),
    dropPeer,
    stop() {
      if (stopped) return;
      stopped = true;
      outbox = [];
      stopSaved?.();
      endpoint.removeEventListener("message", listener);
      for (const p of [...watches.keys()]) dropPeer(p);
    },
  };
}

/** `whole`: send the value whole (the server lacked the base of a diff). */
/**
 * `whole`: send the value whole (the server lacked the base of a diff); `retryOf`: the id of that refused diff (the
 * server holds this caller's later calls until it), `seq`: the base number the value went out with.
 */
/** `order`: the caller's order (its first request id): a retry goes out under a new id, but replays keep this order. */
type Call = { op: Op; a: unknown[]; order: number; resolve(v: unknown): void; reject(e: unknown): void; whole?: boolean; diffed?: boolean; retryOf?: number | undefined; seq?: number };
/**
 * What a call writes: of two that write the same, the earlier one must not run last. (Cached values are one thing: they run
 * in their order, and queries share rows.) An answer says nothing of older calls that write something else: a store may
 * answer a value before a mutation that was put earlier (`OfflineStore.queuePending`).
 */
const writes = ({ op, a }: Call): string | undefined => {
  if (op === "applyPatch" || op === "clear") return "values";
  if (op === "putPending") return `mutation ${(a[0] as PendingMutationRecord).mid}`;
  if (op === "removePending") return `mutation ${a[0] as string}`;
  return op === "setIdentity" || op === "setClientId" ? op : undefined;
};
/** `g`: its current establishment; `last`: the last value it got (what a diff applies to). */
type RemoteWatch = { req: LocalQueryRequest; onResult(r: LocalQueryResult | undefined): void; onError?(e: Error): void; g: number; last: unknown };

export interface RemoteStorageOptions {
  /** This caller's address (default: random). */
  id?: string;
  /** The server's address (default `"*"`). */
  to?: string;
  /** Instead of posting, run calls here (a tab that became the leader runs its own calls locally). */
  local?: ServableStorage | null;
  /** A server announced itself (after the calls in flight were resent to it). */
  onLeader?(from: string): void;
}

/**
 * The client side: a StorageAdapter whose calls run on a remote `serveStorage`. Calls in flight are resent when a
 * new server announces itself (`k: "leader"`), and watches are re-established there.
 */
export class RemoteStorage implements StorageAdapter {
  readonly id: string;
  readonly persistPending: PendingStorage;
  private syncSpecs: SyncSpec[] = [];
  private seq = 0;
  private readonly inflight = new Map<number, Call>();
  private readonly watches = new Map<number, RemoteWatch>();
  /** Local unwatch functions while calls run locally. */
  private readonly localWatches = new Map<number, () => void>();
  private local: ServableStorage | null;
  /** No server to send to (see setUnavailable): calls fail with this until one announces itself. */
  private unavailable: Error | null = null;
  /** The server is gone for good (setUnavailable permanent): calls fail with this, announcements are ignored. */
  private dead: Error | null = null;
  private readonly to: string;
  private readonly onLeader: ((from: string) => void) | undefined;
  private closed = false;
  /** The current server's name (`""`: not known; undefined: calls say nothing of it, see `onMessage`). */
  private server: string | undefined = "";
  /** How often in a row, with no answer in between, a call was refused as one for another server. */
  private misdirected = 0;
  /** The current server takes `applyDiff` (feature "diff"). */
  private diffs = false;
  /** The current server takes batches (feature "batch"): calls posted in one task go as one message. */
  private batching = false;
  private outbox: Msg[] = [];
  private flushing = false;
  private watchGen = 0;
  /** Query key → the last value sent to the current server (`seq` numbers it). */
  private readonly bases = new Map<string, { seq: number; value: unknown }>();
  private baseSeq = 0;
  /** `clear()` calls on their way: saved notices do not count meanwhile. */
  private clearing = 0;
  /** Query key → this tab's `applyPatch` calls still on their way: notices do not describe them yet. */
  private readonly patching = new Map<string, number>();
  /** Query key → what the server's storage last said it holds (saved notices). */
  private readonly savedRecs = new Map<string, { version: number; epoch: string | null; owner: string | null; fp: string | null; freshUntil: number | null }>();
  private readonly listener = (ev: { data: unknown }) => this.onMessage(ev.data);

  constructor(
    private readonly endpoint: Endpoint,
    options: RemoteStorageOptions = {},
  ) {
    this.id = options.id ?? randomId();
    this.to = options.to ?? "*";
    this.local = options.local ?? null;
    this.onLeader = options.onLeader;
    endpoint.addEventListener("message", this.listener);
    this.persistPending = {
      getClientId: () => this.call("getClientId") as Promise<string | null>,
      setClientId: (id) => this.call("setClientId", id) as Promise<void>,
      load: () => this.call("loadPending") as Promise<PendingMutationRecord[]>,
      put: (r) => this.call("putPending", r) as Promise<void>,
      remove: (mid) => this.call("removePending", mid) as Promise<void>,
      // (A server from before 0.12 does not know it, and answers an error: the client sends them.)
      has: (mids) => this.call("hasPending", mids) as Promise<string[]>,
    };
  }

  /** Known after `load()` (the server's `sync` specs, as names). */
  get sync(): readonly SyncSpec[] {
    return this.syncSpecs;
  }

  async load(): Promise<{ identity?: LocalIdentity | null }> {
    const r = (await this.call("load")) as { identity?: LocalIdentity | null; sync?: SyncSpec[]; features?: unknown; server?: unknown };
    this.syncSpecs = r.sync ?? [];
    if (!this.local) {
      this.diffs = Array.isArray(r.features) && r.features.includes("diff");
      this.batching = Array.isArray(r.features) && r.features.includes("batch");
      this.server = typeof r.server === "string" ? r.server : "";
    }
    return { identity: r.identity ?? null };
  }
  applyPatch(u: QueryUpdate): Promise<void> {
    // The storage holds this value already (another tab handed it over): nothing to send.
    if (!this.local && this.isSaved(u)) return Promise.resolve();
    if (this.local) return this.call("applyPatch", u) as Promise<void>;
    const key = keyOf(u);
    this.patching.set(key, (this.patching.get(key) ?? 0) + 1);
    const done = () => {
      const n = (this.patching.get(key) ?? 1) - 1;
      if (n > 0) this.patching.set(key, n);
      else this.patching.delete(key);
    };
    const p = this.call("applyPatch", u) as Promise<void>;
    p.then(done, done);
    return p;
  }

  /**
   * The server's storage said it holds `u`'s value, or a newer one of the same epoch: the store would skip `u` (its
   * rule). The same version is skipped only for the same known identity with the same value (`fp`, which a value
   * changed at that version without a commit does not match) while the store would not refresh it (`freshUntil`); an
   * older leader's notice has neither, and then the same version is sent.
   */
  private isSaved(u: QueryUpdate): boolean {
    // A clear queued before this update will drop what the notices describe: the update must follow it.
    if (this.clearing) return false;
    // An earlier update of this query still on its way: the notices describe what the storage held before it, so
    // this one must follow it (sending A then B again would otherwise leave A stored).
    if (this.patching.has(keyOf(u))) return false;
    const s = this.savedRecs.get(keyOf(u));
    if (!s || s.epoch === null || s.epoch !== u.epoch) return false;
    if (u.version < s.version) return true;
    if (u.version !== s.version || s.fp === null || s.freshUntil === null || !(Date.now() < s.freshUntil)) return false;
    const owner = updateOwner(u);
    if (owner === undefined || owner === UNKNOWN_OWNER || s.owner !== owner) return false;
    // CPU only (a structural hash, memoized per object: the rows the client kept cost nothing): cheaper than handing
    // the value over. The leader's store compares the values in full before it skips a write; here a collision
    // (about 2^-53) would leave the record at the same version until its refresh, as before.
    return hasFingerprint(u.value, s.fp);
  }
  async runQueryLocally(req: LocalQueryRequest): Promise<LocalQueryResult | undefined> {
    return ((await this.call("runQueryLocally", req)) as LocalQueryResult | null) ?? undefined;
  }
  setIdentity(identity: LocalIdentity | null): Promise<void> {
    return this.call("setIdentity", identity) as Promise<void>;
  }
  flush(): Promise<void> {
    return this.call("flush") as Promise<void>;
  }
  clear(): Promise<void> {
    this.savedRecs.clear();
    this.clearing++;
    const p = this.call("clear") as Promise<void>;
    const done = () => void this.clearing--;
    p.then(done, done);
    return p;
  }

  watchQueryLocally(req: LocalQueryRequest, onResult: (r: LocalQueryResult | undefined) => void, onError?: (e: Error) => void): () => void {
    const wid = ++this.seq;
    this.watches.set(wid, { req, onResult, ...(onError ? { onError } : {}), g: 0, last: NONE });
    this.establish(wid);
    return () => {
      if (!this.watches.delete(wid)) return;
      const off = this.localWatches.get(wid);
      if (off) {
        this.localWatches.delete(wid);
        off();
      } else if (!this.closed && !this.unavailable) void this.call("unwatch", wid).catch(() => undefined);
    };
  }

  private establish(wid: number): void {
    const w = this.watches.get(wid);
    if (!w || this.closed) return;
    if (this.unavailable) {
      // Kept: established again when a server announces itself.
      w.onError?.(this.unavailable);
      return;
    }
    const local = this.local;
    if (local?.watchQueryLocally) {
      this.localWatches.set(wid, local.watchQueryLocally(w.req, w.onResult, w.onError));
      return;
    }
    if (local) {
      // One-shot fallback for adapters without watches, as serveStorage gives followers.
      this.localWatches.set(wid, () => {});
      const live = () => this.watches.get(wid) === w && this.local === local && !this.closed;
      Promise.resolve()
        .then(() => local.runQueryLocally(w.req))
        .then(
          (r) => live() && w.onResult(r),
          (e) => live() && w.onError?.(e as Error),
        );
      return;
    }
    // A new establishment: results of the previous one (still on their way) are ignored, and diffs start over.
    w.g = ++this.watchGen;
    w.last = NONE;
    this.call("watch", wid, w.req, { g: w.g, diff: true } satisfies WatchOpts).catch((e) => w.onError?.(e as Error));
  }

  /**
   * Run calls here from now on (null: post them again). Calls in flight are re-run on the new target and watches
   * re-established there.
   */
  setLocal(local: ServableStorage | null): void {
    if (this.dead) return;
    for (const off of this.localWatches.values()) off();
    this.localWatches.clear();
    this.local = local;
    this.savedRecs.clear();
    this.unavailable = null;
    this.resend();
  }

  /**
   * Nobody serves now (a tab that could not open the storage gave up the lead): calls in flight and new calls
   * fail with `error` instead of waiting, watches get `error` once. The next server that announces itself ends
   * this — calls go to it and watches are re-established there.
   */
  setUnavailable(error: Error, options: { permanent?: boolean } = {}): void {
    if (this.closed || this.dead) return;
    for (const off of this.localWatches.values()) off();
    this.localWatches.clear();
    this.local = null;
    this.unavailable = error;
    this.outbox = [];
    // Permanent (the server itself died, e.g. a crashed Worker): no announcement brings it back.
    if (options.permanent) this.dead = error;
    for (const [id, c] of [...this.inflight]) {
      this.inflight.delete(id);
      if (c.op === "watch" || c.op === "unwatch") c.resolve(undefined);
      else c.reject(error);
    }
    for (const wid of this.watches.keys()) this.establish(wid);
  }

  private call(op: Op, ...a: unknown[]): Promise<unknown> {
    if (this.closed) return Promise.reject(new Error("offline storage: closed"));
    if (this.unavailable) return Promise.reject(this.unavailable);
    return new Promise((resolve, reject) => {
      const id = ++this.seq;
      this.inflight.set(id, { op, a, order: id, resolve, reject });
      this.dispatch(id);
    });
  }

  private dispatch(id: number): void {
    const c = this.inflight.get(id);
    if (!c) return;
    if (this.local) {
      const local = this.local;
      invoke(local, c.op, c.a).then(
        (v) => {
          if (this.inflight.get(id) !== c || this.local !== local) return;
          this.inflight.delete(id);
          c.resolve(v);
        },
        (e) => {
          if (this.inflight.get(id) !== c || this.local !== local) return;
          this.inflight.delete(id);
          c.reject(e);
        },
      );
      return;
    }
    let op = c.op;
    let a = c.a;
    if (op === "applyPatch") [op, a] = this.wireUpdate(c);
    const retry = c.retryOf;
    c.retryOf = undefined;
    this.send({ ember: TAG, k: "req", id, from: this.id, to: this.to, op, a, b: 1, ...(this.server !== undefined ? { l: this.server } : {}), ...(retry !== undefined ? { r: retry } : {}) } satisfies Req);
  }

  /** Posts a call: with a server that takes batches, what is posted in one task goes together a microtask later. */
  private send(m: Req): void {
    if (!this.batching) return this.endpoint.postMessage(m);
    this.outbox.push(m);
    if (this.flushing) return;
    this.flushing = true;
    queueMicrotask(() => this.flushOutbox());
  }

  private flushOutbox(): void {
    this.flushing = false;
    const q = this.outbox;
    this.outbox = [];
    if (this.closed || !q.length) return;
    this.endpoint.postMessage(q.length === 1 ? q[0] : ({ ember: TAG, k: "batch", m: q } satisfies Batch));
  }

  /** An update as it goes out: a diff against the last value sent for its query when the server takes them. */
  private wireUpdate(c: Call): [Op, unknown[]] {
    const u = c.a[0] as QueryUpdate;
    // The retry of a refused diff: the same base number as then, so the calls after it (diffs against this value,
    // held by the server meanwhile) still find their base. What was sent since stays this caller's latest base.
    if (c.retryOf !== undefined && c.seq !== undefined) return ["applyPatch", [u, c.seq]];
    const key = keyOf(u);
    const seq = ++this.baseSeq;
    c.seq = seq;
    const base = this.bases.get(key);
    c.diffed = false;
    if (this.diffs && base && !c.whole) {
      let diff: RowDiff | ValueDiff | null = null;
      try {
        diff = identityDiff(base.value, u.value);
      } catch {
        diff = null;
      }
      if (diff) {
        remember(this.bases, key, { seq, value: u.value }, MAX_BASES);
        c.diffed = true;
        const { value: _value, ...rest } = u;
        return ["applyDiff", [rest, diff, base.seq, seq]];
      }
    }
    remember(this.bases, key, { seq, value: u.value }, MAX_BASES);
    return ["applyPatch", [u, seq]];
  }

  /**
   * A new server (or a local target): every call still in flight runs again there, in the caller's order (not by
   * request id: a whole-value retry has a newer id than the calls made after it); watches too. Each call goes out
   * under a new request id, so only the server it was last sent to can answer it: a late answer of the previous
   * server (to the old id) finds nothing.
   */
  private resend(): void {
    const calls = [...this.inflight].sort(([, x], [, y]) => x.order - y.order);
    this.inflight.clear();
    // What had not gone out yet was addressed to the previous server (its ids, its bases): resent below instead.
    this.outbox = [];
    // The new server holds none of the values sent to the old one: whole values again.
    this.bases.clear();
    // It may be the same one, or have read some of these calls: what it holds for this caller comes again too.
    if (!this.local) this.endpoint.postMessage({ ember: TAG, k: "bye", from: this.id } satisfies Bye);
    for (const [, c] of calls) {
      // (Un)watch calls addressed the old server: every live watch is established afresh below.
      if (c.op === "watch" || c.op === "unwatch") c.resolve(undefined);
      // Stored already (the old server said so before going): not sent again.
      else if (c.op === "applyPatch" && this.isSaved(c.a[0] as QueryUpdate)) c.resolve(undefined);
      else {
        const id = ++this.seq;
        this.inflight.set(id, c);
        this.dispatch(id);
      }
    }
    for (const wid of this.watches.keys()) this.establish(wid);
  }

  /**
   * `x` ran: an older call that wrote the same thing and whose answer was lost is not sent again (it would undo `x`).
   * Done, as far as its caller can tell. But not a `clear`: again, it costs cached values, and dropped, it may leave some.
   */
  private replaced(x: Call): void {
    const what = writes(x);
    if (what === undefined) return;
    for (const [id, c] of this.inflight) {
      if (c.order > x.order || c.op === "clear" || writes(c) !== what) continue;
      this.inflight.delete(id);
      c.resolve(undefined);
    }
  }

  private onMessage(m: unknown): void {
    if (!isMsg(m) || this.closed) return;
    if (m.k === "batch") {
      for (const x of Array.isArray(m.m) ? m.m : []) this.onMessage(x);
      return;
    }
    if (m.k === "saved") {
      for (const [key, version, epoch, owner, fp, freshUntil] of m.p ?? []) {
        // An older leader sends the first four only.
        const known = { fp: typeof fp === "string" ? fp : null, freshUntil: typeof freshUntil === "number" ? freshUntil : null };
        remember(this.savedRecs, key, { version, epoch, owner, ...known }, MAX_SAVED);
      }
      for (const key of m.d ?? []) this.savedRecs.delete(key);
      return;
    }
    if (m.k === "leader") {
      if (this.local || this.dead) return;
      this.unavailable = null;
      this.diffs = Array.isArray(m.f) && m.f.includes("diff");
      this.batching = Array.isArray(m.f) && m.f.includes("batch");
      this.server = typeof m.l === "string" ? m.l : "";
      this.resend();
      // What the previous server said it held stays true of the storage, but the new one says it from now on.
      this.savedRecs.clear();
      this.onLeader?.(m.from);
      return;
    }
    if (m.k === "res" && m.to === this.id) {
      const c = this.inflight.get(m.id);
      if (!c) return;
      if (m.e?.code === OTHER_SERVER) {
        // This caller knew of none, missed the announcement, or read it before an older one.
        this.server = ++this.misdirected > MAX_MISDIRECTED ? undefined : (m.l ?? "");
        return this.resend();
      }
      this.misdirected = 0;
      this.inflight.delete(m.id);
      if (m.ok) this.replaced(c);
      if (m.ok) c.resolve(m.v);
      else if (c.diffed && (m.e?.code === NO_BASE || /unknown operation/.test(m.e?.message ?? ""))) {
        // The server does not hold our base (or does not speak diffs): the whole value, under a new id. A server
        // that refused it for lack of a base holds our later calls until this retry comes (`r`).
        if (m.e?.code !== NO_BASE) this.diffs = false;
        else c.retryOf = m.id;
        c.whole = true;
        const id = ++this.seq;
        this.inflight.set(id, c);
        this.dispatch(id);
      } else c.reject(fromErr(m.e!));
      return;
    }
    if (m.k === "watch" && m.to === this.id) {
      const w = this.watches.get(m.wid);
      if (!w) return;
      // An earlier establishment's (an older server sends no `g`: whole values only).
      if (m.g !== undefined && m.g !== w.g) return;
      if (m.e) {
        w.last = NONE;
        w.onError?.(fromErr(m.e));
        return;
      }
      if (m.d !== undefined) {
        let value: unknown;
        try {
          if (w.last === NONE) throw new Error("no base");
          value = applyAnyDiff(w.last, m.d);
        } catch {
          // Not applicable here: establish the watch again (a whole value first).
          this.establish(m.wid);
          return;
        }
        w.last = value;
        w.onResult({ ...(m.r as Omit<LocalQueryResult, "value">), value } as LocalQueryResult);
        return;
      }
      const r = (m.r as LocalQueryResult | null | undefined) ?? undefined;
      w.last = r ? r.value : NONE;
      w.onResult(r);
    }
  }

  /** Closes the served storage itself (then this caller): e.g. the Worker's database before terminating it. */
  async shutdown(): Promise<void> {
    if (this.closed) return;
    await this.call("close").catch(() => undefined);
    this.detach();
  }

  /** Stop: pending calls are rejected, the server drops this caller's watches. */
  close(): void | Promise<void> {
    this.detach();
  }

  protected detach(): void {
    if (this.closed) return;
    this.closed = true;
    for (const off of this.localWatches.values()) off();
    this.localWatches.clear();
    this.watches.clear();
    this.outbox = [];
    if (!this.local) this.endpoint.postMessage({ ember: TAG, k: "bye", from: this.id } satisfies Bye);
    this.endpoint.removeEventListener("message", this.listener);
    for (const c of this.inflight.values()) c.reject(new Error("offline storage: closed"));
    this.inflight.clear();
  }
}
