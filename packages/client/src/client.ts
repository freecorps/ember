import { browserConnectivity, type ConnectivityEvent, type ConnectivitySource } from "./connectivity.ts";
import type { Asker, httpOutcome } from "./http-mutation.ts";
import { EmberError, errorFromWire, type WireErrorLike } from "./errors.ts";
import { isRateLimited } from "./rate-limited.ts";
import { CHANNEL_KEEPALIVE_MS, Channels, type Channel, type ChannelOptions } from "./channels.ts";
import type { ClientFiles, UploadData, UploadedFile, UploadFileOptions } from "./files.ts";
import {
  getFunctionName,
  getFunctionShard,
  routeShard,
  unsafeRef,
  type AnyFunctionReference,
  type ArgsAndOptions,
  type FunctionReference,
} from "./functions.ts";
import { applyRowDiff, applyValueDiff, claimKey, redirected, reuseUnchanged, unencodable, validate, type ObjectShape, type RowDiff, type ShardSpec, type ValueDiff } from "@freecorps/ember-values";
import { readOnly } from "./frozen.ts";
import { jwtPayload, tokenEnd } from "./jwt.ts";
import { MAX_BATCH_BYTES, MAX_BATCH_MESSAGES, PING, PONG, PROTOCOL_VERSION, type ClientMessage, type Id, type LastWords, type ServerMessage } from "./protocol.ts";
import type { RumCollector, RumMetric, RumOptions } from "./rum.ts";
import {
  isStorageAdapter,
  MemoryPendingStorage,
  type LocalIdentity,
  type LocalQueryResult,
  type PendingMutationRecord,
  type PendingStorage,
  type StorageAdapter,
} from "./storage.ts";
import { hashToken } from "./token-hash.ts";
import { upgradeProtocols } from "./upgrade.ts";
import { copyArgs, parse, stableStringify, stringify } from "./wire.ts";
import type { PageHost } from "./paginate.ts";
import { RoutedStore, type ClaimRoute } from "./route.ts";
import { FrameQueue, withoutStale, zframeSupported } from "./zframe.ts";
import type { CachedSnapshot, SnapshotCache } from "./snapshot-cache.ts";
// Type-only: the multi-tab hub and the upload helpers are subpaths (`@freecorps/ember-client/multitab`, `/files`), or a
// lazy `import()` for the old options, never in the static graph of an app that does not use them.
import type { MultiTab, MultiTabHost, MultiTabOptions, MultiTabPlugin, TabRole } from "./multitab.ts";
import type { ClientPlugin, ClientPluginCall, ClientPluginHost, ClientPluginMutation, ClientSessionEvent } from "./plugins.ts";

// ------------------------------------------------------------------------------------------------ public types

/** The subset of the WHATWG WebSocket the client uses (browsers, React Native, `ws`, undici). */
export interface WebSocketLike {
  readonly readyState: number;
  send(data: string): void;
  close(code?: number, reason?: string): void;
  onopen: ((ev: any) => void) | null;
  onmessage: ((ev: { data: unknown }) => void) | null;
  onclose: ((ev: any) => void) | null;
  onerror: ((ev: any) => void) | null;
}
export type WebSocketConstructor = new (url: string, protocols?: string[]) => WebSocketLike;

/**
 * The token source. `fresh` (#217 b4, docs/design/auth-refresh.md §5.1): the shard refused the last token as revoked
 * (`revoked: true`), so a cached or Worker-refreshed JWT may predate the revocation; a fetcher that can should skip its
 * cache and mint at the Auth DO (`EmberAuthClient.fetchToken`, `/token` with `x-ember-grant: none`). A fetcher that
 * ignores it still works: the retries back off.
 */
export type AuthTokenFetcher = (opts?: { fresh?: boolean }) => Promise<string | null | undefined> | string | null | undefined;

export interface EmberClientOptions {
  /** Deployment URL: `https://app.example.com` (or `wss://...`). Sockets go to `/ws`, one-shots to `/api/*`. */
  url: string;
  /** Returns the current auth token (a short JWT), or null when signed out. Called on connect and on `authExpired`. */
  auth?: AuthTokenFetcher;
  /**
   * Where unconfirmed mutations are kept (`PendingStorage`, default memory), or a full offline `StorageAdapter`
   * (`@freecorps/ember-offline`: IndexedDB, expo-sqlite) that also persists query results and runs registered
   * queries locally on cold start / offline.
   */
  storage?: PendingStorage | StorageAdapter;
  /**
   * Optimistic updates by mutation name, used when a call passes none, and for mutations restored from storage
   * after a restart (their closures are gone): with them, offline edits stay visible across reloads.
   */
  optimisticUpdates?: Record<string, OptimisticUpdate<any>>;
  /**
   * WebSocket implementation. Default: `globalThis.WebSocket`. `null`: no sockets at all — a client that renders on a
   * server (SSR; Node 22+ and Workers have a global WebSocket): queries go over HTTP, and `useSuspenseQuery` reads them
   * once (`fetchForHydration` + `hydrate`) instead of subscribing.
   */
  WebSocket?: WebSocketConstructor | null;
  /**
   * fetch implementation for the calls over HTTP. Default: `globalThis.fetch`. No redirect is an answer: `url` has to be
   * the final address. One of your own has to pass `init.redirect` (`"manual"`) on, or it takes the arguments, and
   * maybe the token, to where a redirect points.
   */
  fetch?: typeof fetch;
  /** Network / lifecycle hooks. Default: browser `online`/`offline`/`visibilitychange` when available; null disables. */
  connectivity?: ConnectivitySource | null;
  /** Shard used when an operation does not name one. */
  defaultShard?: string;
  /** Reconnect backoff with "equal jitter". Defaults: 250 ms, 30 s, factor 2. */
  backoff?: { initialMs?: number; maxMs?: number; factor?: number };
  /** Heartbeat with the literal "ping"/"pong" frames. Defaults: 25 s interval, 10 s timeout. `false` disables. */
  heartbeat?: { intervalMs?: number; timeoutMs?: number } | false;
  /**
   * Protocol v1.1 per-row patch diffs (feature "rowdiff"): array-of-docs results are patched with
   * `{remove, upsert, at?, order?}` instead of the whole value when that is smaller; and (feature "vdiff") objects
   * holding arrays of docs (`paginate()`'s `{page, ...}`) with a value diff. Default true.
   */
  rowDiff?: boolean;
  /**
   * Feature "zframe" (protocol v1.5): ask the shard to send frames above 2 KiB compressed (raw DEFLATE, binary
   * messages), decoded here with `DecompressionStream`. A large `snap` or `patch` is typically 5–10× smaller on the
   * wire (a 120-row list: 21.6 KB → 2.5 KB), at the cost of the shard's CPU to compress it (billed) and the client's to
   * decompress. Worth it on slow or metered links (mobile web); off by default. Announced only where the platform
   * decodes it (not React Native/Hermes); a runtime without the feature keeps sending text.
   */
  zframe?: boolean;
  /** How long a shard socket stays open without subscriptions or pending mutations. Default 10 s. */
  idleTimeoutMs?: number;
  /**
   * How long a subscription stays live after its last listener leaves. A listener that comes back within it (a route
   * change and back, a list item remounting) reuses the live subscription and its value: no `unsub` + `sub` round
   * trip. At most `UNSUBSCRIBE_GRACE_MAX` (64) wait at once; the oldest goes first. Default 0: dropped at the end of
   * the turn (an unsubscribe + resubscribe in the same tick still keeps it).
   */
  unsubscribeGraceMs?: number;
  /**
   * Pre-warm (PLAN §19 "First request"): open the shard socket while the auth token is being fetched (the TLS
   * handshake and the Durable Object's cold wake overlap the token round trip) and send the subscriptions right after
   * `hello`, without waiting for `ready` (the server handles a socket's frames in order). Default true; `false` =
   * token first, then socket, then subscriptions after `ready`.
   */
  pipelineConnect?: boolean;
  /**
   * Send the token with the request that opens a socket too, for an app that says which shards a caller may reach
   * (`defineApp({ admitShard })`): the Worker is asked before the shard is, and by then only that request is there. The socket then
   * waits for the token before it opens (as with `pipelineConnect: false`, but the subscriptions still go right after `hello`). The token goes as a
   * WebSocket subprotocol, never in the URL, and only if it is a JWT (that of `@freecorps/ember-auth`'s clients is): the Worker's logs may keep that header. Needs a runtime of 0.13.1 or later: a browser closes a socket whose server does not
   * know what it was offered. Default false.
   */
  tokenInUpgrade?: boolean;
  /**
   * While a shard's socket is still opening, fetch the first value of a new subscription over HTTP (one round trip
   * to the shard instead of the upgrade plus `sub`) and subscribe with `resume`, so the socket answers `unchanged`.
   * Only when there is no auth, or the token is known before the socket opens (a token fetched over the network takes
   * as long as the upgrade: nothing to save). At most `httpFirstLimit` (default 8) per connection attempt. Default true,
   * but false in a page on another origin than Ember's: there each fetch costs a preflight, or is refused.
   * The fetches of one turn for one shard go out as one `POST /api/query/batch` (one request and one shard call) on a
   * runtime that serves it (feature "qbatch"); an older one gets `POST /api/query` per query.
   */
  httpFirst?: boolean;
  httpFirstLimit?: number;
  /**
   * Refresh a JWT this long before it ends and send `{t:"auth"}`. Default 30 s. `false` disables. With an `iat` it ends
   * after its own life (`exp - iat`), whatever this device's clock says.
   */
  refreshAuthBeforeExpiryMs?: number | false;
  /**
   * For `@freecorps/ember-convex-compat`, not for an app: every refusal of a token is handled as one marked `revoked`.
   * The source is asked at once with `{ fresh: true }`, then later each time, and nothing is shown, asked or written as
   * nobody meanwhile. Its source counts the refusals and signs out (`clearAuth`).
   * @internal
   */
  retryRefusedAuth?: boolean;
  /** Stable client id (else read from storage, else generated and stored). */
  clientId?: string;
  /** Errors not tied to a call (`err` without qid, failed auth refresh, ...). */
  onError?: (error: EmberError, info: { shard?: string }) => void;
  /** Result of a mutation restored from storage after a restart (no caller is waiting for it). */
  onRestoredMutationResult?: (record: PendingMutationRecord, result: { ok: true; value: unknown } | { ok: false; error: EmberError }) => void;
  /**
   * Argument shapes by function name (`argShapes` from `_generated/validators`): arguments are validated before they
   * are sent (and before an offline mutation is queued); an invalid call rejects with `ValidationError`
   * (`data.issues`, `outcome: "rejected"`). Defaults and id tables are the server's business.
   */
  validate?: Readonly<Record<string, object>>;
  /**
   * A light snapshot cache without the offline engine (`keyValueSnapshotCache(localStorage)`, `memorySnapshotCache()`):
   * the last confirmed value of each subscription, per identity. A repeat visit shows it at once (`source: "cache"`)
   * and subscribes with `resume` from it: the shard answers `unchanged` when nothing the query read has changed. Never
   * holds errors; cleared on sign-out; a value stored under one identity is never shown or resumed under another, nor
   * with an expired token. Ignored when `storage` is a full offline `StorageAdapter` (it caches values itself).
   */
  snapshotCache?: SnapshotCache;
  /**
   * One WebSocket per shard for every tab of the origin (opt-in): the tab holding a Web Lock keeps the sockets and the
   * other tabs' clients go through it over a BroadcastChannel; each tab's subscriptions, mutations and identity stay
   * its own (a tab signed in as someone else gets a socket of its own), and a leader that goes away hands over to the
   * next tab (mutations without an answer are resent with the same mid and the shared clientId: the shard dedups
   * them). Tabs subscribed to the same query share one subscription on the shard (contracts.md "Multi-tab").
   * Without Web Locks or BroadcastChannel (React Native, older Node, old browsers) nothing changes.
   *
   * `multiTab({ name, openTimeoutMs, ... })` from `@freecorps/ember-client/multitab`: the hub is in the app's bundle
   * only when it uses it. `true` or a plain `{ name, ... }` still work: the hub is then loaded with `import()` when the
   * client is built (a chunk of its own in a bundler that splits code), and the first socket waits for it.
   */
  multiTab?: boolean | MultiTabOptions | MultiTabPlugin;
  /**
   * `files()` from `@freecorps/ember-client/files`: `client.files` is the upload helper itself. Without it, the
   * first `client.files.upload()` loads it with `import()` (a chunk of its own in a bundler that splits code).
   */
  files?: (client: EmberClient) => FilesApi;
  /**
   * Real-user latency (contracts.md "RUM"), opt-in: a `sampleRate` share of sessions (drawn once per client) measures
   * socket connect, heartbeat RTT, mutation ack and the first value of a subscription, per shard kind and Durable
   * Object colo, and posts small histograms to `/api/_ember/rum` (every 60 s, on `pagehide`, on `close()`). Nothing
   * personal is sent. A session not drawn loads and measures nothing.
   */
  rum?: RumOptions;
  /**
   * Plugins between the app and the wire (`ClientPlugin`, plugins.ts): they transform the args of queries and
   * mutations, every result (snapshots, patches, pages, one-shot answers) and what optimistic updates see, and hear
   * of sign-out. The E2EE plugin (`@freecorps/ember-e2ee/client`) is one. ONE plugin: several are composed with
   * `composePlugins(a, b)` (args through them in order, results in reverse order), which stays out of the bundle of
   * an app that does not call it; more than one here throws. Without plugins nothing of this runs.
   */
  plugins?: readonly ClientPlugin[];
  /** Injected for tests. */
  random?: () => number;
}

/**
 * A query's value fetched on the server (SSR, a loader) with what the browser client needs to subscribe without
 * downloading it again (`client.fetchForHydration` → serialize with `encodeJson` → `client.hydrate`). Its args, shard
 * and value are the app's data; `version`, `epoch` and `ik` are the shard's.
 */
export interface HydratedQuery<T = unknown> {
  readonly fn: string;
  readonly args: Record<string, unknown>;
  readonly shard: string;
  readonly value: T;
  readonly version: number;
  readonly epoch: string;
  readonly ik: string;
}

export type QueryStatus = "loading" | "success" | "error";

export interface QuerySnapshot<T = unknown> {
  readonly status: QueryStatus;
  /** Optimistic view: confirmed value with pending optimistic updates applied. */
  readonly value: T | undefined;
  readonly error: EmberError | undefined;
  /** True when `value` includes unconfirmed optimistic changes. */
  readonly optimistic: boolean;
  /**
   * Set while the value comes from offline storage, before the server's first answer in this session: `local`
   * (computed from replicated rows) or `cache` (the last stored server value). Absent once confirmed.
   */
  readonly source?: "local" | "cache";
}

export interface ShardOptions {
  shard?: string;
}

export interface QueryOptions extends ShardOptions {
  /**
   * Override automatic transport selection. "socket" sends q on an existing ready socket even without negotiation
   * (requires a runtime that supports q). Without an open socket, queries always fall back to HTTP.
   */
  transport?: "socket" | "http";
}

/** A query reference (`api.x.y`). */
export type QueryReference = FunctionReference<"query", any, any, any, any, any>;
export type MutationReference = FunctionReference<"mutation", any, any, any, any, any>;
export type ActionReference = FunctionReference<"action", any, any, any, any, any>;

export interface OptimisticLocalStore {
  /** Current (optimistic) value of a subscribed query, or undefined when it is not loaded. */
  getQuery<Q extends QueryReference>(ref: Q, ...rest: ArgsAndOptions<Q, ShardOptions>): Q["_returnType"] | undefined;
  /** Overwrite a query's visible value until the mutation settles. */
  setQuery<Q extends QueryReference>(ref: Q, args: Q["_args"], value: Q["_returnType"] | undefined, opts?: ShardOptions): void;
  /**
   * `setQuery(ref, args, fn(current))` when the query is loaded (a no-op otherwise): the usual "add this row to the
   * list" update, typed by the query's result.
   */
  updateQuery<Q extends QueryReference>(ref: Q, args: Q["_args"], fn: (current: Q["_returnType"]) => Q["_returnType"], opts?: ShardOptions): void;
  /** Every loaded query of a function, with its args. */
  getAllQueries<Q extends QueryReference>(ref: Q, opts?: ShardOptions): Array<{ args: Q["_args"]; value: Q["_returnType"] | undefined }>;
}

/**
 * `mutation`: the pending mutation this update is for, the same object on every re-run while it is pending (a
 * stable key for anything the update derives once, such as local ids).
 */
export type OptimisticUpdate<Args = Record<string, unknown>> = (store: OptimisticLocalStore, args: Args, mutation: PendingMutationRecord) => void;

/** One entry of `optimisticUpdatesFor(...)`: a mutation and its update, typed by the mutation's args. */
export type OptimisticEntry = { readonly name: string; readonly update: OptimisticUpdate<any> };

/** `optimistic(api.todos.add, (store, { listId, text }) => ...)`: `args` typed by the mutation. */
export function optimistic<M extends MutationReference>(ref: M, update: OptimisticUpdate<M["_args"]>): OptimisticEntry {
  return { name: getFunctionName(ref), update: update as OptimisticUpdate<any> };
}

/**
 * The client's `optimisticUpdates` option from typed entries (they also apply to mutations restored after a restart):
 * `new EmberClient({ optimisticUpdates: optimisticUpdatesFor(optimistic(api.todos.add, ...), ...) })`.
 */
export function optimisticUpdatesFor(...entries: OptimisticEntry[]): Record<string, OptimisticUpdate<any>> {
  const out: Record<string, OptimisticUpdate<any>> = {};
  for (const e of entries) {
    if (out[e.name]) throw new EmberError("bad_args", `optimisticUpdatesFor: ${e.name} given twice`);
    out[e.name] = e.update;
  }
  return out;
}

export interface MutationOptions<Args = Record<string, unknown>> extends ShardOptions {
  optimisticUpdate?: OptimisticUpdate<Args>;
  /**
   * For `@freecorps/ember-convex-compat`: asked once the optimistic update ran for the first time. An error: the call
   * rejects with it, and nothing is sent.
   * @internal
   */
  veto?: () => unknown;
}

export type ShardConnectionState = "idle" | "connecting" | "open" | "waiting" | "offline";

export interface ConnectionState {
  readonly online: boolean;
  /**
   * Every shard the client has a socket for, or had one until it went idle and something of the shard is still kept
   * (waiting acks). A shard whose idle socket closed with nothing left (`idleTimeoutMs` after its last subscription,
   * query and mutation) leaves the list.
   */
  readonly shards: Readonly<Record<string, ShardConnectionState>>;
  /** All shards that are needed are open. */
  readonly connected: boolean;
  /**
   * A socket was open at least once since the client was made, for any shard: before that nothing was lost, it is still
   * loading. A shard that the client turns to later (another organization) is in `shards`.
   */
  readonly hasEverConnected: boolean;
  readonly pendingMutations: number;
  /** Calls of `action` that have not ended. They are not queued: a tab that closes may cut one short. */
  readonly pendingActions: number;
}

// ------------------------------------------------------------------------------------------------ internals

interface Sub {
  /** RUM: when the subscription was created, until its first value from the server. */
  rumAt?: number | undefined;
  key: string;
  shard: string;
  fn: string;
  args: Record<string, unknown>;
  argsJson: string;
  /**
   * Stable for the life of the subscription (reused on every socket): the server only answers a `resume` with
   * `unchanged` when the last snapshot of `(clientId, qid)` was computed under the same identity.
   */
  qid: string;
  listeners: Set<() => void>;
  confirmed: { value: unknown } | null;
  /** From the offline StorageAdapter until `confirmed` arrives. */
  local: LocalQueryResult | null;
  /** `identityGen` the request behind `local` was made under: it is someone else's value once that changes. */
  localGen?: number;
  /** Stops the adapter's local watch (`watchQueryLocally`). */
  unwatchLocal?: (() => void) | undefined;
  /** Bumped by each read of the offline adapter / snapshot cache: only the latest one may set `local`. */
  localSeq?: number;
  version: number;
  epoch: string | null;
  /** `authGen` at the time `confirmed` was produced: resume is only valid for the same identity. */
  authGen: number;
  /** `conn.authSeq` when its last `sub` went out: an `auth` sent after it covers that `sub`'s `auth_expired` refusal. */
  sentAuthSeq?: number;
  /** Identity tag of `confirmed` (feature "ident"), echoed in `resume.ik`. */
  ik?: string | undefined;
  /**
   * Its first value is being fetched over HTTP (`httpFirst`): the pipelined `sub` waits for it, or for `ready` (which
   * cancels the fetch: the socket's snapshot replaces it, one download instead of two).
   */
  httpFirst?: boolean;
  /** Cancels that fetch (`ready` first, unsubscribe, `close()`). */
  httpAbort?: AbortController | undefined;
  /** `confirmed` came over HTTP (`httpFirst`), not from a socket yet. */
  fromHttp?: boolean;
  /**
   * Whose value `confirmed` is, as a cache key (`identityCacheKey`): `"anon"` signed out; undefined when the client
   * cannot tell (an opaque token): such a value is never cached.
   */
  owner?: Owner | undefined;
  /** The offline/snapshot cache is being read: the `sub` waits for it (to resume from a cached value), briefly. */
  localPending?: boolean;
  localTimer?: ReturnType<typeof setTimeout> | undefined;
  /** The cached value the last `sub` asked to resume from (`unchanged` makes it the confirmed value). */
  resumeBase?: { value: unknown; ik: string } | undefined;
  /**
   * The value the last `sub` offered in `resume` (`unchanged` confirms that one only), and `conn.authSeq` when it went:
   * an `auth` frame sent since means the shard may have answered for the identity before it, not the socket's now.
   */
  resumeOffered?: { value: unknown; authSeq: number } | undefined;
  /**
   * A `sub` went out on this socket and its answer has not come: a `patch` for other queries does not make this value
   * current (the shard has not checked it yet), so neither the version nor the snapshot cache moves with it.
   */
  awaitingReply?: boolean;
  /** Called once the shard says `unchanged` of the value shown (its listeners hear nothing then). */
  same?: Set<() => void> | undefined;
  error: EmberError | null;
  /**
   * With plugins: what `result` made of the base value `src` (`v`; the previous one while a promise is pending, null
   * after `refresh()`), or its error.
   */
  dec?: { src: unknown; v: { value: unknown } | null; err?: EmberError | undefined } | undefined;
  snapshot: QuerySnapshot;
  /** `identityGen` when its last listener left: whose value it holds while it has none. */
  leftGen?: number;
  /** No listener left: dropped when this fires (`unsubscribeGraceMs`), unless one comes back. */
  graceTimer?: ReturnType<typeof setTimeout> | undefined;
}

interface Pending {
  record: PendingMutationRecord;
  /** Its place in the order of the calls (below 0: restored). */
  n: number;
  /** Cleared once a `patch` lists the mid: the confirmed state already includes the mutation's effects. */
  update: OptimisticUpdate | undefined;
  /** An `auth_expired` mres was answered by re-auth + resend (done at most once). */
  authRetried: boolean;
  /** Not sent: the shard has not said that the socket runs as who is signed in, or nobody is (it waits for its own). */
  held?: boolean;
  /** `conn.authSeq` when the `mut` was last sent. */
  sentAuthSeq: number;
  /** Called while its token source had not said who it is: whose it is, is written with its first answer. */
  unnamed?: boolean;
  /** `unnamed`, and its source is the first of this session: it may well be who was signed in last (`lastUser`). */
  guess?: boolean;
  /** Read from storage: an earlier session called it, or another tab that may still be open. */
  restored?: boolean;
  /** It went out on the socket that is open, and has no answer yet. */
  out?: boolean;
  /** How many times it went out with no answer yet: it may have run. */
  open?: number;
  /** The source (`authGen`), the token (undefined: not known yet) and the `opaqueEra` it was called under. */
  by?: Asker & { era: number };
  /** Plugins: the args its optimistic update runs with (in memory only), and whether `mutationArgs` is still running. */
  opt?: Record<string, unknown> | undefined;
  /** While its plugin seals it: releases its place in the order (after the mutations before it), so a dropped one never blocks the rest. */
  turn?: (() => void) | undefined;
  /**
   * Plugins: `identityGen` when its `mut` first went out, on a socket carrying the client's current token; false when
   * that socket ran as someone the client no longer is, or once it went out again (a refusal after a resend may be of
   * its own earlier, committed attempt). A plugin's `retry` is asked only about a refusal with a number here, and the
   * new call goes only as that identity.
   */
  ig?: number | false;
  resolve(value: unknown): void;
  /** `server`: refused by the server (only such a refusal can go through a plugin's `retry`). */
  reject(e: EmberError, server?: boolean): void;
}

/**
 * What the shard answers a `mut` before it looks at its `mid`, so whatever an earlier send of it did: an identity that is
 * over or cannot be checked, a function that is not there (any more), a shard that runs nothing.
 */
const BEFORE_MID = /^(auth_expired|unauthenticated|auth_unavailable|reauth_required|FunctionNotFound|InvalidFunction|MigrationRefused|MigrationFailed|StorageFormatTooNew|RuntimeSchemaTooNew|PartialWrite|TransactionGuardOff)$/;
/** A send of it had no answer, or it is an earlier session's (whose sends nobody knows). */
const mayHaveRun = (p: Pending): boolean => !!p.open || p.restored === true;

/**
 * `auth` frames of a socket up to the marker that tells whether the shard took them. With a channel there is one behind each;
 * with none, nobody has to know yet, and they share the one that the first channel asks for.
 */
interface ClaimsAsk {
  mark: string | undefined;
  /** The claims (`accessKey`) of the last ones, and how many in a row had them. */
  key: string;
  sent: number;
  /** A refusal may be of one before those. */
  earlier: boolean;
  refused: number;
  error?: EmberError;
}

interface Conn {
  /** RUM: when the current socket was created (until its `ready`), and when the last heartbeat ping went (until its pong). */
  rumOpenAt?: number | undefined;
  rumPingAt?: number | undefined;
  /** The colo the shard said it runs in (feature "rum"). */
  colo?: string | undefined;
  /**
   * The token the shard runs this socket under, as far as the shard said (null: nobody's). An `auth` that was only sent
   * is in `next`: values are someone's, and writes go, by this one.
   */
  as?: string | null | undefined;
  /**
   * An `auth` for someone else (or that may be) with no answer yet: its token, the `authSeq` it went as, and the marker a
   * waiting write asked for (`askNext`). A refusal of it leaves nobody.
   */
  next?: { token: string; seq: number; mark?: string } | undefined;
  /** The marker sent before the last change of user: refusals that come before its answer are about who was before. */
  fence?: string | undefined;
  /** An `auth` with a token went out, and nothing says that the shard answered all of them. */
  unsure?: boolean;
  /**
   * Set by each `auth` with a token, until the shard has answered a frame sent after it. Till then an `authExpired` may be
   * of the token before (one comes for every frame refused, and several were on their way): the shard is asked, once,
   * with a marker. `said` is the one that waits for its answer (a revoked one, if any was).
   */
  doubt?: { mark?: string; said?: Extract<ServerMessage, { t: "authExpired" }> } | undefined;
  /** `retryRefusedAuth`: the marker sent after the last `auth` of the same user, and its token: its answer says it is accepted. */
  proof?: readonly [id: string, token: string] | undefined;
  shard: string;
  ws: WebSocketLike | null;
  gen: number;
  state: ShardConnectionState;
  ready: boolean;
  /** `hello` went out on the current socket: with `pipelineConnect`, subscriptions may follow before `ready`. */
  helloSent: boolean;
  /** The server confirmed feature "ident" on the current socket: `resume` carries the snapshot's identity tag. */
  ident?: boolean;
  query?: boolean;
  /**
   * `authGen` of the identity this socket runs as (the token of its `hello` or last `auth`); -1 when unknown. A
   * one-shot query only uses the socket while it equals the client's: during a sign-in/out it goes over HTTP.
   */
  authGen?: number;
  /** One-shot callers belong only to this socket; never persisted or replayed on another socket. */
  queries: Map<string, { resolve: (value: unknown) => void; reject: (error: EmberError) => void; retry: (why?: EmberError) => void }>;
  /**
   * The server confirmed feature "ack" on the current socket: settled mutations are acknowledged (`{t:"ack"}`), so the
   * shard never writes a dedup row for them. `acks` waits for the next flush; `ackGen` is the socket they belong to
   * and `ackAuth` the `authGen` it ran as: a socket that drops keeps them for the next one of the same identity.
   */
  ack?: boolean;
  /** The server confirmed feature "ephemeral" on the current socket: channels join on it. */
  ephemeral?: boolean;
  /**
   * The server confirmed feature "batch" on the current socket: what one turn sends goes out as one frame (a JSON
   * array), at the end of the turn. `out` waits for that flush.
   */
  batch?: boolean;
  /**
   * What the last `ready` from this shard said about "batch" (kept across sockets; undefined: never connected). Until
   * a server said no, subscriptions pipelined before `ready` go in one array frame too.
   */
  serverBatch?: boolean;
  /**
   * This turn's frame (`flushOut`): its messages, the qids of the `sub`s and `unsub`s among them, the index of each
   * `mut` by mid (a mutation dropped before the flush is taken out: `drop`) and of each `sub` by qid (an `unsub` of
   * the same turn takes both out: the shard never hears of that subscription). `acks`/`ackVersion`: the acks it
   * carries, put back if the send fails.
   */
  out?: { frames: string[]; bytes: number; subs: string[]; unsubs: string[]; muts: Map<Id, number>; subAt: Map<string, number>; acks: Id[]; ackVersion?: number | undefined } | undefined;
  /**
   * The socket whose `send` threw: nothing more goes out on it (a later frame of the same loop could run under the
   * identity of an `auth` frame that was lost), until it is dropped right after the loop (`sendFrame`).
   */
  failedWs?: WebSocketLike | undefined;
  /**
   * Array frames sent before `ready` (optimistically: the server has not confirmed "batch" yet) and the qids of the
   * `sub`s and `unsub`s they carried. A server without the feature refuses each such frame (one qid-less
   * `bad_frame`): those subs are sent again one by one (the unsubs too, unless their sub was refused as well), and
   * that many refusals are not reported.
   */
  batchPipelined?: { arrays: number; qids: Set<string>; unsubs: Set<string> } | undefined;
  acks?: Id[];
  ackGen?: number;
  ackAuth?: number;
  /** Lowest `mres` version among `acks` (they go out early once the shard's version has moved far past it). */
  ackVersion?: number | undefined;
  ackTimer?: ReturnType<typeof setTimeout> | null;
  /** Removals from pending storage still running before their `ack` can go out (the socket stays needed). */
  acking?: number;
  /**
   * Qids whose `sub` went out before `ready` with `resume.ik` (pipelined: the tag came from an "ident" server of the
   * same epoch). If `ready` does not confirm "ident" (a rolled-back runtime), that server refused them as bad frames:
   * they are sent again without the tag, and that many qid-less `bad_frame` errors are not reported.
   */
  ikPipelined?: Set<string> | undefined;
  /** Pending qid-less `bad_frame` refusals of `ikPipelined` subs, swallowed instead of reported. */
  ikRefusals?: number;
  attempt: number;
  /**
   * The last socket closed with 1013 (a shard holding mutations until it registers, catalog §5 step 3): `attempt` is
   * kept across the next `ready` until a mutation of this shard gets a final `mres` or a socket stays open
   * `STEADY_MS` (`steadyTimer`), so consecutive 1013 closes back off instead of reconnecting every ≈ 250 ms.
   */
  slowed?: boolean;
  /** The Worker refuses another socket until then (`err` with `retryAfterMs`), and with which token it was asked: undefined when it was not told (no `tokenInUpgrade`), so that no other helps. */
  hold?: { until: number; token: string | null | undefined } | undefined;
  /** Its next try waits for the token source, which asked not to be called before (`sourceWait`). */
  forSource?: boolean;
  steadyTimer?: ReturnType<typeof setTimeout> | null;
  epoch: string | null;
  /** Subscriptions registered on the current socket, by qid. */
  qids: Map<string, Sub>;
  /**
   * Mutations that went out before the last `auth` of the same user, until the shard has answered them or `past`, and
   * those refused as `auth_expired` that wait to go again; in the order of the calls. Later ones wait for them, so a
   * shard runs them in that order.
   */
  first?: Set<Pending> | undefined;
  /** The marker sent after that `auth`: once it is answered, what went out before is handled, also what gets no answer. */
  past?: string | undefined;
  /**
   * The storage is asked which restored mutations it still has, before they go out: nothing goes before it says
   * (`true`). Then, for the turn in which they go: those.
   */
  looking?: true | ReadonlySet<Pending> | undefined;
  /** Subscriptions the shard refused as `auth_expired` with no fresh token yet: sent again with the next `auth`. */
  authRefused?: Set<Sub> | undefined;
  retryTimer: ReturnType<typeof setTimeout> | null;
  /**
   * `online`/`foreground` arrived while an attempt was in flight: if that attempt fails, its retry waits the short
   * spread delay (`spreadDelay`), not the backoff. Cleared on `ready` and on `offline`.
   */
  quickRetry?: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  pingTimer: ReturnType<typeof setTimeout> | null;
  /** `Date.now()` of the last frame from the current socket: the heartbeat pings only after that long a silence. */
  heardAt?: number;
  /** `Date.now()` of the last frame this client sent (a joined channel's member must send one every so often). */
  sentAt?: number;
  deadlineTimer: ReturnType<typeof setTimeout> | null;
  /** Count of `auth` frames sent on this shard's sockets. */
  authSeq: number;
  /** The token the current socket last sent (`hello` or `auth`; null: none): sent again only once `tokenRefused`. */
  lastToken?: string | null | undefined;
  /** The server refused `lastToken` and the source had nothing newer: any other token goes out as soon as it is known. */
  tokenRefused?: boolean;
  /**
   * From an `auth` of the same user with other claims until the shard is known to run with those of the last one. It goes
   * on with the claims before when it refuses one (#807): no channel is in on those. `runs`: the claims it took last, as
   * far as it has answered (undefined: one of several). `asks`: what it has not answered. `error`: it refused the last one.
   */
  claims?: { runs: string | undefined; asks: ClaimsAsk[]; error?: EmberError | undefined } | undefined;
  /** The last token refused here, how often in a row, and until when it is not tried again (`accepted`). */
  bad?: { token: string; times: number; until: number } | undefined;
  /** `authGen` when the current attempt to connect began: whose source its token was asked of. */
  startGen?: number;
  /** The next connection's `hello` carries the token known now: the source just gave it, and is not asked again. */
  tokenNext?: boolean;
  /** The token that the socket was opened with (`tokenInUpgrade`): what the Worker judged, whatever `hello` carries. */
  offered?: string | null | undefined;
  /** The Worker said that it is no longer good. */
  offerEnded?: boolean;
  /**
   * The app keeps the caller from the shard (`shard_refused`), until the next socket opens: with which token, and whether
   * it was no longer good, so that any other is worth a try (else one of another access).
   */
  shut?: { token: string | null; ended: boolean; error: EmberError; gen: number } | undefined;
  /** Refusals as revoked in a row (`revokedDelay`), the last one's time, `authGen` and token. */
  revoked?: { tries: number; at: number; gen: number; token: string | null | undefined } | undefined;
  /** The next connection's `hello` carries a fresh token (a `hello` refused as revoked). */
  freshNext?: boolean;
  /** The fresh `auth` scheduled after an `auth` refused as revoked. */
  revokedTimer?: ReturnType<typeof setTimeout> | null;
  /**
   * A refusal as revoked being retried (`retryRevoked`), from the first step to the outcome of the backoff: while it is
   * set, `conn.reauth` is its `wait`, so a frame refused meanwhile (`mres`, `sub`) waits for that fresh `auth` instead
   * of starting a plain one (§5.1).
   */
  revokedRetry?: { wait: Promise<ReauthOutcome>; done: (r: ReauthOutcome) => void; seq: number } | null;
  /** `reauth` in flight asks for a fresh token. */
  reauthFresh?: boolean;
  /** HTTP first fetches started for the current connection attempt (`httpFirst`). */
  httpFirsts?: number;
  /** Subscriptions of this shard whose first value is still coming over HTTP (`httpFirst`). */
  httpFirstWaiting?: Set<Sub> | undefined;
  /** Those whose answer came: their `sub`s go together once the last one settles (one frame, not one each). */
  httpFirstDone?: Sub[] | undefined;
  /** HTTP first fetches started this turn, sent together at its end (`flushHttpBatch`). */
  httpBatch?: HttpFirstItem[] | undefined;
  /** In-flight refresh after `authExpired` (shared by every frame that bounced). */
  reauth: Promise<ReauthOutcome> | null;
}

/** An HTTP first value: the shard's version, epoch and the caller's identity tag (`resume` of the `sub` after it). */
type HttpFirstValue = { value: unknown; version: number; epoch: string; ik: string };
/** And the token that the request went out with. */
type HttpFirstAnswer = HttpFirstValue & { sentAs: string | null };

/** One `httpFirst` fetch waiting for the end of its turn: the generations it was asked under, and its answer. */
interface HttpFirstItem {
  sub: Sub;
  signal: AbortSignal | undefined;
  authGen: number;
  identityGen: number;
  resolve: (r: HttpFirstAnswer | null) => void;
  reject: (e: unknown) => void;
}

/** An HTTP call's answer: status, parsed body, whose token it went with (`ownerKey`), the `authGen` it started under. */
/** `identityGen`: the identity it was sent as (after its token was read; null when no token was known yet). */
type HttpAnswer = { status: number; body: unknown; owner: string; authGen: number; identityGen: number | null };

/** One query of `query()` / `fetchForHydration` waiting for the end of its turn (`flushQueries`). */
interface QueuedQuery {
  fn: string;
  /** The arguments encoded when the query was asked (`stringify`): a caller changing its object later changes nothing. */
  args: string;
  /**
   * `authGen` / `identityGen` when it was asked: the request reads the token at flush, so a query asked as one identity
   * is never sent (or answered) with another's (`flushQueries` refuses it with `identity_changed`). `identityGen` is
   * null when the token was not known yet: the query goes as whoever the source's first answer says (as one alone would).
   */
  authGen: number;
  identityGen: number | null;
  resolve: (r: HttpAnswer) => void;
  reject: (e: unknown) => void;
}

/** Most queries one `POST /api/query/batch` carries (the runtime's `MAX_QUERY_BATCH`). */
const MAX_QUERY_BATCH = 32;

/** `{fn, args, shard?}` as JSON text, `args` already encoded (the canonical JSON composes: a value's text is its parts'). */
function queryEntry(fn: string, args: string, shard?: string): string {
  return `{"fn":${JSON.stringify(fn)},"args":${args}${shard === undefined ? "" : `,"shard":${JSON.stringify(shard)}`}}`;
}

/** Whether this is a page (or a worker of one) on another origin than `base`'s. */
const crossOrigin = (base: string) => {
  const g = globalThis as { location?: { href: string; origin: string }; navigator?: { product?: string } };
  // (Expo gives React Native a `location`, but its `fetch` has no CORS.)
  if (!g.location || g.navigator?.product === "ReactNative") return false;
  try {
    return new URL(base, g.location.href).origin !== g.location.origin;
  } catch {
    return false; // a `location` that some code made up, not a page's
  }
};

/** An HTTP query answer as `httpFirst` uses it: a value with version, epoch and `ik` (an older runtime: null). */
function httpFirstValue(r: unknown): HttpFirstValue | null {
  const b = r as { ok?: unknown; value?: unknown; version?: unknown; epoch?: unknown; ik?: unknown } | null;
  if (b?.ok !== true || typeof b.version !== "number" || typeof b.epoch !== "string" || typeof b.ik !== "string") return null;
  return { value: b.value, version: b.version, epoch: b.epoch, ik: b.ik };
}

/** A confirmed value another subscription starts from (pagination pins a page with the value it already holds). */
interface Seed {
  value: unknown;
  version: number;
  epoch: string | null;
  ik: string | undefined;
  authGen: number;
  fromHttp: boolean;
  owner: Owner | undefined;
}

/** Who a confirmed value was computed for: its cache key (`identityCacheKey`) and the identity (null: signed out). */
type Owner = { key: string; identity: LocalIdentity | null };

/** How long a new subscription waits for the offline / snapshot cache before its `sub` goes without `resume`. */
const LOCAL_WAIT_MS = 250;
/** At most this many subscriptions without listeners wait out `unsubscribeGraceMs` at once. */
const UNSUBSCRIBE_GRACE_MAX = 64;
/** Reconnects after `online`/`foreground` are spread over up to this long (no thundering herd). */
const RECONNECT_SPREAD_MS = 250;
/** The longest wait that a server may ask of the next socket (`retryAfterMs`). */
const MAX_HOLD_MS = 60_000;
/** The longest that a token source may ask not to be called again (`data.retryAfterMs` of a `RateLimited` error). */
const MAX_SOURCE_WAIT_MS = 3_600_000;
/** After a 1013 close, a socket that stays open this long ends the kept backoff (catalog §5, slice 4c). */
const STEADY_MS = 60_000;
/** Longest wait between refreshes that keep getting the same token back. */
const REFRESH_BACKOFF_MAX_MS = 30_000;
/**
 * A socket refused as revoked retries with a fresh token at once, then after 1, 2, 4, 8, 16 and 32 s (63 s ≥ A at its
 * maximum + S + 2 s, docs/design/auth-refresh.md §5.1), then gives up. A refusal more than this long after the last one
 * starts the count again.
 */
const REVOKED_RETRIES = 6;
const REVOKED_RESET_MS = 64_000;
/**
 * An HTTP call refused as revoked again after its fresh retry is sent once more this long after that refusal: S plus the
 * 1 s granularity of `iat`, so the Auth DO's clock (at most S behind the shard's) has passed the revocation by 1 s.
 */
const REVOKED_HTTP_RETRY_MS = 2_000;
/**
 * Feature "ack": settled mutations are acknowledged together, at most this long after the first (or with any other
 * frame going out, `ACK_MAX` waiting, a busy shard (`ACK_VERSION_SPAN`), the page hidden, or before the socket
 * closes). Only the fallback for an app that went quiet: an ack alone is one more Durable Object event (and wakes a
 * hibernated one), so it waits long enough for most to ride with the next frame instead. Waiting is safe: the shard
 * keeps an outcome in its ring for `changeLogVersions` (default 256) commits and then in the dedup generations, so a
 * retry always finds it; an ack that comes after its slot is reused only costs that one spill row.
 */
const ACK_DELAY_MS = 30_000;
/** Acks waiting that go out at once. */
const ACK_MAX = 64;
/** Most acks kept for the next socket while the shard has none (the oldest go first: their outcomes left the ring). */
const ACK_KEEP_MAX = 4_096;
/** Acks go out at once when the shard's version has moved this far past the oldest one waiting (a busy shard). */
const ACK_VERSION_SPAN = 64;
/** RUM: mutations in flight whose `ack` time is measured (a mark is dropped when its mutation settles or is dropped). */
const RUM_MAX_IN_FLIGHT = 256;

/** The identity tag (`ik`) of every shard for who is signed out. */
const VISITOR_TAG = "950fm1zb10";

/** Cache key of an identity: who a cached value belongs to. */
const identityCacheKey = (id: LocalIdentity | null): string => (id ? `u\u0000${id.issuer ?? ""}\u0000${id.subject}` : "anon");

/** The owner of a value computed for `token` (undefined: an opaque token, nobody can tell whose). */
function tokenOwner(token: string | null): Owner | undefined {
  if (!token) return { key: "anon", identity: null };
  const id = jwtIdentity(token);
  return id ? { key: identityCacheKey(id), identity: id } : undefined;
}

/**
 * Whom a token answers for, to compare within this process: its identity's cache key, `"anon"` without one, the token
 * itself when opaque (no identity to read: another token may be anyone).
 */
function ownerKey(token: string | null): string {
  return tokenOwner(token)?.key ?? `opaque:${token}`;
}

/**
 * Whom a token answers for and what it may grant (an `org`, roles): a renewal (only `exp`/`iat`/`nbf`/`jti` move) keeps
 * the key, a token for the same user in another org does not.
 */
const accessKey = (token: string | null): string => `${ownerKey(token)}\u0000${token ? authzClaimsKey(token) : ""}`;

/**
 * Two tokens of one identity (a renewed JWT): the same subject, or both opaque (nothing to compare: the fetcher is the
 * same, and `identityGen` catches a JWT that says otherwise).
 */
function sameOwner(a: string, b: string): boolean {
  return tokenOwner(a)?.key === tokenOwner(b)?.key;
}

/** The same user for certain: what a write may go out again as. */
const sameKnown = (a: string, b: string): boolean => a === b || (!opaque(a) && sameOwner(a, b));

/** `answeredAs` of a token that does not say whose it is. */
const UNSAID = "?";

const opaque = (token: string | null | undefined): token is string => !!token && !jwtIdentity(token);

/** sent: a fresh `auth` went out; failed: no token; gone: the socket was replaced (hello carries the token). */
type ReauthOutcome = "sent" | "failed" | "gone";

/** What optimistic updates build on: the confirmed value, else the offline adapter's local one. */
const baseOf = (s: Sub | undefined): { value: unknown } | null => (s ? (s.confirmed ?? s.local) : null);

const isThen = (x: unknown): x is PromiseLike<unknown> => typeof (x as { then?: unknown } | null)?.then === "function";
/** A plugin's failure as the client reports it (a plugin's own error objects are kept as they are). */
const plugErr = (e: unknown): EmberError => (e instanceof Error ? e : new EmberError("plugin_error", String(e))) as EmberError;
/** The asynchronous half of the plugins' path (plugin-run.ts): one `import()`, a chunk loaded only by a client given a plugin. */
const run = () => import("./plugin-run.ts");
/** A frozen snapshot (not optimistic). */
const snapOf = (status: QuerySnapshot["status"], value?: unknown, error?: unknown): QuerySnapshot => Object.freeze({ status, value, error, optimistic: false }) as QuerySnapshot;
const LOADING: QuerySnapshot = snapOf("loading");

const OPEN = 1;

/** A query is never answered as anyone but who asked it. */
const notSent = () => new EmberError("identity_changed", "the signed-in identity changed before the query was sent");

function randomId(random: () => number, len = 16): string {
  const c = typeof crypto !== "undefined" ? (crypto as Crypto) : undefined;
  if (c?.randomUUID && random === Math.random) return c.randomUUID().replace(/-/g, "").slice(0, len);
  let s = "";
  while (s.length < len) s += Math.floor(random() * 36).toString(36);
  return s;
}

/** What the client reads of a JWT (decoded once per token: the same token is looked at on every frame and refresh). */
type JwtInfo = { exp: number | null; identity: LocalIdentity | null };
const jwtCache = new Map<string, JwtInfo>();
const NOT_JWT: JwtInfo = Object.freeze({ exp: null, identity: null });

function jwtInfo(token: string): JwtInfo {
  const hit = jwtCache.get(token);
  if (hit) return hit;
  let info = NOT_JWT;
  const p = jwtPayload(token);
  if (p) {
    const identity = typeof p.sub !== "string" ? null : Object.freeze(typeof p.iss === "string" ? { subject: p.sub, issuer: p.iss } : { subject: p.sub });
    info = Object.freeze({ exp: typeof p.exp === "number" ? p.exp : null, identity });
  }
  // A few tokens live at once (the current one, the one being refreshed): keep the last ones.
  if (jwtCache.size >= 8) jwtCache.delete(jwtCache.keys().next().value!);
  jwtCache.set(token, info);
  return info;
}

function jwtExp(token: string): number | null {
  return jwtInfo(token).exp;
}

/** A JWT's claims but its times and id (`exp`, `iat`, `nbf`, `jti`), as a stable string: what a renewal keeps. */
function authzClaimsKey(token: string): string {
  const p = jwtPayload(token);
  if (!p) return "";
  const keys = Object.keys(p).filter((k) => k !== "exp" && k !== "iat" && k !== "nbf" && k !== "jti").sort();
  return JSON.stringify(keys.map((k) => [k, canonicalClaim((p as Record<string, unknown>)[k])]));
}

/** A claim value with every nested object's keys in order: the same claims in another key order are the same key. */
function canonicalClaim(v: unknown): unknown {
  if (Array.isArray(v)) return v.map(canonicalClaim);
  if (v && typeof v === "object") {
    const o = v as Record<string, unknown>;
    // Tagged, so an object never serializes like an array of pairs (`{a: 1}` vs `[["a", 1]]`, `{}` vs `[]`).
    return {
      o: Object.keys(o)
        .sort()
        .map((k) => [k, canonicalClaim(o[k])]),
    };
  }
  return v;
}

/** `{subject: sub, issuer: iss}` of a JWT payload (not verified: only used to run queries on local data). */
function jwtIdentity(token: string): LocalIdentity | null {
  const id = jwtInfo(token).identity;
  // A copy: callers may keep or compare it, never share the cached object.
  return id ? { ...id } : null;
}

/** `client.files`: uploads (PLAN §7). `ClientFiles` (`@freecorps/ember-client/files`) is one. */
export interface FilesApi {
  /** Absolute URL for a path returned by the server (proxy-mode URLs are paths on the deployment). */
  url(pathOrUrl: string): string;
  upload(data: UploadData, opts?: UploadFileOptions): Promise<UploadedFile>;
}

/** `client.files` without option `files`: the helper is loaded on the first upload (`url` needs none of it). */
function lazyFiles(client: EmberClient): FilesApi {
  let real: Promise<ClientFiles> | undefined;
  const load = () =>
    (real ??= import("./files.ts").then(
      (m) => new m.ClientFiles(client),
      (e: unknown) => {
        real = undefined; // a chunk that failed to load (offline) is tried again on the next upload
        throw e;
      },
    ));
  return {
    url: (pathOrUrl) => (/^https?:\/\//.test(pathOrUrl) ? pathOrUrl : `${client.url.replace(/^ws(s?):/, "http$1:")}${pathOrUrl.startsWith("/") ? "" : "/"}${pathOrUrl}`),
    upload: async (data, opts) => {
      // (The arguments of its mutation as they are at the call, before the helper is loaded.)
      const own = opts?.args ? { ...opts, args: copyArgs(opts.args) } : opts;
      return (await load()).upload(data, own);
    },
  };
}

/**
 * Web Locks and BroadcastChannel are there (as `multiTabSupported`, without loading its module): the older `multiTab`
 * option loads the hub only where it can run, and `tabRole` is null at once where it cannot.
 */
function canShareTabs(o: MultiTabOptions): boolean {
  const g = globalThis as { navigator?: { locks?: { request?: unknown } }; BroadcastChannel?: unknown };
  const locks = o.locks !== undefined ? o.locks : typeof g.navigator?.locks?.request === "function" ? g.navigator.locks : null;
  const bc = o.BroadcastChannel !== undefined ? o.BroadcastChannel : typeof g.BroadcastChannel === "function" ? g.BroadcastChannel : null;
  return !!locks && !!bc;
}

/** Option `multiTab` given as a plugin (`multiTab()`), not as the older `true` / options object. */
const isMultiTabPlugin = (x: unknown): x is MultiTabPlugin => typeof x === "object" && x !== null && (x as { kind?: unknown }).kind === "ember.multiTab" && typeof (x as { create?: unknown }).create === "function";

// ------------------------------------------------------------------------------------------------ client

export class EmberClient {
  readonly url: string;
  private readonly wsBase: string;
  private readonly httpBase: string;
  private WS: WebSocketConstructor | undefined;
  /** Option `multiTab` in an environment that can coordinate tabs: `WS` makes virtual sockets through the leader. */
  private tabs: MultiTab | null = null;
  /** The older `multiTab: true | {...}`: the hub's module is being loaded (`import()`); sockets and the clientId wait. */
  private tabsLoading: Promise<void> | null = null;
  private readonly fetchImpl: typeof fetch | undefined;
  private readonly storage: PendingStorage;
  private offline: StorageAdapter | null;
  /** The light snapshot cache (option `snapshotCache`), when there is no offline adapter. */
  private readonly snapshots: SnapshotCache | null;
  /**
   * Values handed over by `hydrate()` until a subscription of the same key starts from them, with the snapshot
   * `watchQuery().getSnapshot()` shows meanwhile (one object per value: stable for `useSyncExternalStore`, so a server
   * render and the browser's hydration show the value, never a loading flash), and whose it is (`ownerKey`):
   * undefined until the client knows who it runs as (a browser's first token), then that identity's; dropped once the
   * fetcher answers for someone else.
   */
  private readonly hydrated = new Map<string, { query: HydratedQuery; snapshot: QuerySnapshot; owner: string | undefined }>();
  /**
   * Whose token read each `fetchForHydration` result (`ownerKey`) and under which `authGen`: `hydrate()` refuses it for
   * anyone else, and once `setAuth` replaced that source (even before the new one answers).
   */
  private readonly hydrationOwners = new WeakMap<HydratedQuery, { owner: string; authGen: number }>();
  /**
   * Whose a serialized entry (from a server render: no `hydrationOwners` record) is: undefined until the client learns
   * who it runs as (the first identity, the one the page was rendered for), then that identity's; null once the
   * identity changed (`setAuth` replaced or removed a source in use, or the fetcher answered for someone else). Then
   * nothing says whom a serialized entry was read for (a preload the app kept from before the switch, a remount that
   * hands it over again): it is never shown, and the hook waits for the live value.
   */
  private serializedOwner: string | null | undefined = undefined;
  private storedIdentity: LocalIdentity | null = null;
  /** The source has said who is signed in (or nobody is), or it was taken away: what the storage remembers is older. */
  private identityTold = false;
  private readonly syncOffs: Array<() => void> = [];
  private readonly random: () => number;
  private readonly sessionId: string;
  private authFetcher: AuthTokenFetcher | undefined;
  private authGen = 0;
  /**
   * Bumped whenever whoever the client runs as may have changed (`setAuth`, a token for someone else): a value
   * produced under an older one (confirmed, local, cached) is never kept for or handed to a listener of the new one.
   */
  private identityGen = 0;
  /**
   * Whether the runtime serves `POST /api/query/batch`: undefined until known (the first batch tries it), true once a
   * `ready` confirmed feature "qbatch", false once a `ready` lacked it or the runtime refused a batch.
   */
  private queryBatch: boolean | undefined;
  private tokenInFlight: Promise<string | null> | null = null;
  /** `post`'s waits before a revoked refusal's second retry: each ends its timer and resolves (`close`). */
  private readonly revokedWaits = new Set<() => void>();
  /** The fetch in flight asks for a fresh token: a plain one may join it, never the reverse. */
  private tokenInFlightFresh = false;
  /** Fetches started, and the newest one whose answer was applied: an older answer never overwrites a newer one. */
  private tokenSeq = 0;
  private tokenApplied = 0;
  /** The `tokenSeq` of the last fresh fetch whose answer was applied (0: none): what a revoked HTTP call may share. */
  private freshApplied = 0;
  private token: string | null = null;
  /** `token` is the current fetcher's answer (false until the first fetch after `setAuth` settles). */
  private tokenKnown = false;
  /** Some fetch of this client settled a token (or none): a later `setAuth` with a fetcher may answer for someone else. */
  private tokenSeen = false;
  /**
   * `storedIdentity` is who the current token source answers for. False after `setAuth` replaced a source that was
   * in use, until a token of the new one says who it is: local queries then wait (or do not run), never as the last.
   */
  private storedCurrent = true;
  /** The last token fetch of this `authGen` failed (and none succeeded since): `fromAuth` stores show it. */
  private tokenError: Error | null = null;
  /** Stores of `fromAuth` functions: told when the token changes (its claim picks their shard). */
  private readonly claimListeners = new Set<() => void>();
  private refreshTimer: ReturnType<typeof setTimeout> | null = null;
  /** When the token that came last ends (`tokenEnd`): counted once, from when it first came. */
  private lasts: { token: string; end: number | null } | undefined;
  /** The last token the server refused with nothing newer to send instead (`watchAuth`). */
  private refused: string | null = null;
  /** `watchAuth`'s listeners (auth.ts): told whenever what it reads of the client may have changed. */
  private authWatchers: Set<() => void> | undefined;
  /** Refreshes that were due and got the same token back: the next one backs off (`armRefresh`). */
  private refreshMisses = 0;
  /**
   * The token source was rate limited, and is not called before `until`: whoever asks meanwhile gets that `error`. `fresh`:
   * so was a question of that kind, or it was turned away since, and no other token than the refused one has come. `call`:
   * the client chose the time (the source named none), and one call may still ask before it.
   */
  private limited: { until: number; ms: number; error: unknown; fresh: boolean; call: boolean } | undefined;
  /** The page is hidden (the app in the background), and a retry of the source waits for it to be back, or the network. */
  private hidden = false;
  private refreshOwed = false;
  /** `tokenSeq` of the failed fetch that `onError` heard of last (`sourceFailed`). */
  private failureTold = 0;
  /** Opaque tokens refused with nothing newer: what was called under one is not the next one's. */
  private opaqueEra = 0;
  /** Hashes of the latest opaque tokens, which stored mutations are recorded under. */
  private readonly hashes = new Map<string, string>();
  /** Without an offline adapter: who was signed in last with this storage (undefined: not read yet). */
  private lastUser: LocalIdentity | null | undefined;
  /** The token of the source replaced last, until the new one answers. */
  private tokenBefore: string | null | undefined;
  /** The source is another function of the same person's (`samePerson`), and has not answered: `tokenBefore` is in use. */
  private renewing = false;
  /** Ends the wait for each answer in flight, when its function is replaced by another of the same person's. */
  private readonly overtaken = new Set<() => void>();
  private readonly accessListeners = new Set<() => void>();
  /** Ends each `reauth` in flight: its source was replaced (it may never answer). */
  private readonly sourceReplaced = new Set<() => void>();

  private clientIdValue: string | null;
  private readonly init: Promise<void>;
  private midCounter = 0;
  private qidCounter = 0;

  private readonly conns = new Map<string, Conn>();
  /** Ephemeral channels (`channel()`, feature "ephemeral"): joined again on every socket of their shard. */
  private readonly chans = new Channels({
    shardOf: (shard) => {
      const s = shard ?? this.options.defaultShard;
      if (!s) throw new EmberError("no_shard", "channel(): no shard given and no defaultShard configured");
      return s;
    },
    ensure: (shard) => void this.ensure(shard),
    release: (shard) => this.release(shard),
    ready: (shard) => {
      const c = this.conns.get(shard);
      return c?.ready && c.ws ? { ephemeral: c.ephemeral === true, foreign: this.foreign(c) || !!c.claims, refused: this.foreign(c) ? undefined : c.claims?.error } : null;
    },
    ask: (shard) => {
      const c = this.conns.get(shard);
      if (c && !this.foreign(c)) return this.markClaims(c);
      // (Not ahead of a retry that waits: `setState` may come at every move.)
      const retries = this.refreshMisses > 0 && (this.refreshTimer !== null || this.refreshOwed);
      if (!retries && this.authFetcher && !this.tokenKnown && !this.tokenInFlight) void this.reauthAll();
    },
    as: (shard) => ({ token: this.conns.get(shard)?.lastToken ?? null, gen: this.authGen }),
    mine: (as) => {
      const { token, gen } = as as { token: string | null; gen: number };
      // (An opaque token that the same source renewed is the same user's, as on an open socket.)
      return accessKey(token) === accessKey(this.token) || (gen === this.authGen && opaque(token) && opaque(this.token));
    },
    send: (shard, m) => {
      const c = this.conns.get(shard);
      if (c) this.send(c, m);
    },
    keep: (shard, m) => {
      const c = this.conns.get(shard);
      if ((c?.ws as { keepsWords?: boolean } | null | undefined)?.keepsWords) this.send(c!, m);
    },
    report: (e, shard) => this.report(e, { shard }),
    joinedFirst: (shard) => {
      const c = this.conns.get(shard);
      if (c) this.keepaliveNow(c);
    },
  });
  private readonly subs = new Map<string, Sub>();
  /** `subs` by shard and by function: a socket's own (`needed`, `hello`, `ready`) and `getAllQueries` walk only theirs. */
  private readonly subsByShard = new Map<string, Set<Sub>>();
  private readonly subsByFn = new Map<string, Set<Sub>>();
  /** Subscriptions with no listener waiting out `unsubscribeGraceMs`, oldest first. */
  private readonly lingering = new Set<Sub>();
  private readonly pending: Pending[] = [];
  private readonly pendingByMid = new Map<string, Pending>();

  private online: boolean;
  private closed = false;
  private readonly stopConnectivity: (() => void) | undefined;
  private stateSnapshot: ConnectionState;
  private readonly stateListeners = new Set<() => void>();
  /** `onIdentityChange` listeners. */
  private readonly identityListeners = new Set<() => void>();
  /** Inside `setAuth` (which tells `onIdentityChange` listeners once, at the end). */
  private settingAuth = false;
  /**
   * Whom the current token source has answered for (`"anon"` or `identityCacheKey`): undefined until its first answer
   * (or, with no source, until a request goes out anonymously). An answer for someone else than this one is an identity
   * change (`onIdentityChange`); the first one is not (`setAuth` already told, if it replaced a source in use).
   */
  private answeredAs: string | undefined;

  private filesApi: FilesApi | undefined;
  /** This session was drawn for RUM (its sockets announce feature "rum" to learn the shard's colo). */
  private rumWanted = false;
  /** RUM collector of a drawn session (loaded on demand), else null. */
  private rum: RumCollector | null = null;
  /** RUM samples taken before the collector loaded (bounded). */
  private rumEarly: Array<{ m: RumMetric; shard: string; colo: string | undefined; ms: number }> | null = [];
  /** RUM: when each pending mutation's `mut` last went out. */
  private readonly rumMutAt = new Map<string, number>();
  /** `options.plugins[0]` (undefined without plugins). */
  private readonly px: ClientPlugin | undefined;
  /** Wire args (after `queryArgs`) → the app's args: `getAllQueries` hands out the latter (only with a plugin). */
  private app: WeakMap<object, Record<string, unknown>> | undefined;
  /** The chain that keeps plugin mutations in call order (each holds it until it is sent or dropped). */
  private lane: Promise<unknown> = Promise.resolve();
  /** Plugins' `retry` calls in flight (each rejects its caller, once, and leaves): `discardPending` cancels them (with `discarded`), `close` with `closed`. */
  private rt: Set<(e: EmberError) => void> | undefined;
  /** The plugin's host (`attach`, and `session("close")`). */
  private host: ClientPluginHost | undefined;

  /** File uploads (PLAN §7): `client.files.upload(data, opts)`. */
  get files(): FilesApi {
    return (this.filesApi ??= this.options.files ? this.options.files(this) : lazyFiles(this));
  }

  constructor(private readonly options: EmberClientOptions) {
    const base = options.url.replace(/\/+$/, "");
    this.url = base;
    this.wsBase = base.replace(/^http(s?):/, "ws$1:");
    this.httpBase = base.replace(/^ws(s?):/, "http$1:");
    const WS = options.WebSocket === null ? undefined : (options.WebSocket ?? (globalThis as { WebSocket?: WebSocketConstructor }).WebSocket);
    this.WS = WS;
    const mt = options.multiTab;
    if (mt && WS) {
      const hb = options.heartbeat === false ? false : { intervalMs: options.heartbeat?.intervalMs ?? 25_000, timeoutMs: options.heartbeat?.timeoutMs ?? 10_000 };
      // The leader keeps the values of queries tabs share with the same diff functions as this client.
      const applyDiff = (prev: unknown, c: { diff?: unknown; vdiff?: unknown }) => (c.diff !== undefined ? applyRowDiff(prev, c.diff as RowDiff) : applyValueDiff(prev, c.vdiff as ValueDiff));
      const hub: MultiTabHost = { name: base, WebSocket: WS, heartbeat: hb, applyDiff };
      const use = (plugin: MultiTabPlugin) => {
        this.tabs = plugin.create(hub);
        if (this.tabs) this.WS = this.tabs.socketConstructor();
      };
      if (isMultiTabPlugin(mt)) use(mt);
      else if (canShareTabs(mt === true ? {} : mt)) {
        this.tabsLoading = import("./multitab.ts").then(
          (m) => {
            this.tabsLoading = null;
            if (!this.closed) use(m.multiTab(mt === true ? {} : mt));
          },
          (e: unknown) => {
            // The chunk did not load (offline): one socket per client, as without the option.
            this.tabsLoading = null;
            this.report(new EmberError("multitab_unavailable", `multiTab could not be loaded: ${(e as Error)?.message ?? String(e)}`), {});
          },
        );
      }
    }
    // (The global one is looked up at each call: an app or a test may replace it after this.)
    this.fetchImpl = options.fetch ?? (typeof fetch === "function" ? (input, init) => fetch(input, init) : undefined);
    this.offline = isStorageAdapter(options.storage) ? options.storage : null;
    this.storage = this.offline ? this.offline.persistPending : ((options.storage as PendingStorage | undefined) ?? new MemoryPendingStorage());
    this.snapshots = this.offline ? null : (options.snapshotCache ?? null);
    this.random = options.random ?? Math.random;
    this.sessionId = randomId(this.random, 10);
    // RUM: one draw per client; only a drawn session loads the collector (a chunk of its own in a bundler that splits).
    const rum = options.rum;
    if (rum && typeof rum.sampleRate === "number" && rum.sampleRate > 0 && this.WS && this.random() < Math.min(1, rum.sampleRate)) {
      this.rumWanted = true;
      void import("./rum.ts").then(
        (m) => {
          const early = this.rumEarly ?? [];
          this.rumEarly = null;
          // Closed while the chunk loaded: what was measured meanwhile still goes out, once, and nothing starts.
          if (this.closed && !early.length) return;
          const c = new m.RumCollector(`${this.httpBase}/api/_ember/rum`, rum, this.fetchImpl);
          // What was measured while the chunk loaded (the page's first connect, its first values).
          for (const x of early) c.record(x.m, x.shard, x.colo, x.ms);
          if (this.closed) c.stop();
          else this.rum = c;
        },
        () => {
          this.rumWanted = false;
          this.rumEarly = null;
        },
      );
    }
    this.authFetcher = options.auth;
    this.clientIdValue = options.clientId ?? null;
    const ps = options.plugins;
    if (ps?.[1]) throw new EmberError("bad_args", "use composePlugins");
    if ((this.px = ps?.[0])) {
      // Loaded now (see plugin-run.ts).
      run().catch(() => {});
      // Its host: `refresh` only (never the client: a plugin nearer the wire than another must not read through it).
      this.px.attach?.((this.host = Object.freeze({ refresh: (l?: boolean) => this.refresh(l) })));
    }

    const connectivity = options.connectivity === undefined ? browserConnectivity() : options.connectivity;
    this.online = connectivity?.isOnline?.() ?? true;
    this.stopConnectivity = connectivity?.subscribe((e) => this.onConnectivity(e));
    this.stateSnapshot = this.buildState();
    this.init = this.initialize();
  }

  // ---------------------------------------------------------------------------------------------- lifecycle

  private async initialize(): Promise<void> {
    if (this.offline) {
      try {
        const r = await this.offline.load();
        const stored = (r && r.identity) ?? null;
        // The source answered while this was read (a sign-out, or who is signed in now): that stands, and is stored.
        const told = this.storedIdentity;
        if (!this.identityTold) this.storedIdentity = stored;
        else if (stored && told ? !sameIdentity(stored, told) : stored !== told) this.storeIdentity(told);
      } catch (e) {
        this.offline = null;
        this.report(new EmberError("storage_error", `offline storage unavailable: ${(e as Error).message}`), {});
      }
    }
    if (this.tabsLoading) await this.tabsLoading;
    if (!this.clientIdValue) {
      let id: string | null = null;
      try {
        id = await this.storage.getClientId();
      } catch {
        // storage unavailable: a fresh id still works, dedup just won't span restarts
      }
      // Several tabs (`multiTab`): one with no clientId of its own takes the leader's, so a mutation keeps its dedup key
      // (identity, clientId, mid) whichever tab's socket it goes out on.
      // An adopted id is stored like a generated one: this tab's queue restored after a reload (the leader gone) keeps
      // the dedup key its mutations went out with.
      const stored = id;
      if (!id && this.tabs) id = await this.tabs.sharedClientId();
      if (!id) id = randomId(this.random, 24);
      if (id !== stored) {
        try {
          await this.storage.setClientId(id);
        } catch {
          /* ignore */
        }
      }
      this.clientIdValue = id;
    }
    this.tabs?.offerClientId(this.clientIdValue);
    if (!this.offline) {
      const user = await Promise.resolve()
        .then(() => this.storage.getLastUser?.())
        .catch(() => null);
      if (this.lastUser === undefined) this.lastUser = user ?? null;
      // (The source answered meanwhile that nobody is signed in.)
      else if (user && !this.lastUser && !this.token) this.uncache(user);
    }
    // Called before this was known.
    for (const p of this.pending) if (p.unnamed && p.guess && !p.turn) this.store(p.record);
    let restored: PendingMutationRecord[] = [];
    try {
      restored = await this.storage.load();
    } catch (e) {
      this.report(new EmberError("storage_error", `could not load pending mutations: ${(e as Error).message}`), {});
    }
    const fresh: Pending[] = [];
    // Not sent again, and may have run before: the app is told, then it goes. The ones after it go on.
    const forget = (record: PendingMutationRecord, code: string, message: string) =>
      void Promise.resolve()
        .then(() => void this.options.onRestoredMutationResult?.(record, { ok: false, error: new EmberError(code, message, undefined, { outcome: "unknown" }) }))
        .catch((e: unknown) => this.report(new EmberError("listener_failed", `onRestoredMutationResult: ${(e as Error)?.message ?? String(e)}`), { shard: record.shard }))
        .then(() => this.storage.remove(record.mid))
        .catch(() => undefined);
    for (const record of restored) {
      // One called since this client started is still pending, or was dropped while this was read: its caller knows, and
      // it must not go out as whoever is signed in now.
      if (record.mid.startsWith(`${this.sessionId}-`) || this.pendingByMid.has(record.mid)) continue;
      const why = unencodable(record.args, "args");
      if (why) {
        // Queued by a version that sent `{}` for a `Date`, which IndexedDB kept as one. It may have run with the `{}`.
        forget(record, "bad_args", `Invalid arguments for ${record.fn}: ${why}; it was not sent again, and may have run before`);
        continue;
      }
      if (record.lastUser === null) {
        forget(record, "identity_changed", "called before it was known who was signed in; it was not sent again, and may have run before");
        continue;
      }
      if (record.lastUser) {
        record.identity = record.lastUser;
        delete record.lastUser;
      }
      // Plugins: the stored args are the wire's; the update runs with what `restoredArgs` makes of them (or not at all).
      const px = this.px;
      const opt = px?.restoredArgs ? px.restoredArgs(record.args, { kind: "mutation", fn: record.fn, shard: record.shard }) : record.args;
      const p: Pending = {
        record,
        n: fresh.length - restored.length,
        // Without plugins `opt` is `record.args` (what the update runs with anyway).
        opt,
        update: opt && this.options.optimisticUpdates?.[record.fn],
        restored: true,
        authRetried: false,
        sentAuthSeq: -1,
        resolve: (value) => this.options.onRestoredMutationResult?.(record, { ok: true, value }),
        reject: (error) => this.options.onRestoredMutationResult?.(record, { ok: false, error }),
      };
      fresh.push(p);
      this.pendingByMid.set(record.mid, p);
    }
    if (fresh.length) {
      // Restored mutations are older than anything issued since construction: they go first.
      this.pending.unshift(...fresh);
      for (const p of fresh) this.ensure(p.record.shard);
      if (fresh.some((p) => p.update)) this.recompute();
      this.emitState();
    }
    for (const spec of this.offline?.sync ?? []) {
      if (this.closed) break;
      try {
        this.syncOffs.push(this.subscribe(typeof spec.query === "string" ? unsafeRef<"query">(spec.query) : spec.query, spec.args ?? {}, spec.shard === undefined ? undefined : { shard: spec.shard }, () => {}));
      } catch (e) {
        this.report(e instanceof EmberError ? e : new EmberError("sync_failed", (e as Error).message), {});
      }
    }
  }

  /** Resolves once the clientId is known and stored pending mutations are loaded. */
  ready(): Promise<void> {
    return this.init;
  }

  get clientId(): string | null {
    return this.clientIdValue;
  }

  /** This tab's part in sharing sockets across tabs (option `multiTab`); null when it does not share them. */
  get tabRole(): TabRole | null {
    return this.tabs?.role ?? (this.tabsLoading ? "starting" : null);
  }

  /**
   * An ephemeral channel of a shard (feature "ephemeral", contracts.md): a room of that shard's sockets with a member
   * list, whose messages the shard broadcasts in memory (no row, no version, nothing persisted or replayed). Who may
   * join is the app's `defineApp({ channels })`. The same name on the same shard returns handles of one channel; it is
   * left once every handle called `leave()`. With `multiTab`, tabs of the same identity share the socket and its member.
   */
  channel<T = unknown, S = unknown>(name: string, opts: ChannelOptions<S> = {}): Channel<T, S> {
    if (this.closed) throw new EmberError("closed", "client closed");
    return this.chans.open<T, S>(name, opts);
  }

  /** Close every socket and stop reconnecting. Pending in-memory callers are rejected; storage is kept. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    // HTTP calls waiting to retry a revoked refusal (`post`) end now, with that refusal.
    for (const w of [...this.revokedWaits]) w();
    this.px?.session?.("close", this.host);
    // RUM: what was measured goes out now.
    this.rum?.stop();
    this.rum = null;
    this.chans.closeAll();
    this.stopConnectivity?.();
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    // (`watchAuth` ends its own timer.)
    this.authMoved();
    for (const conn of this.conns.values()) {
      for (const sub of [...(conn.httpFirstWaiting ?? [])]) this.cancelHttpFirst(undefined, sub);
      conn.httpFirstWaiting = undefined;
      conn.httpFirstDone = undefined;
      this.flushAcks(conn);
      this.flushOut(conn);
      this.dropSocket(conn);
      this.clearTimer(conn, "retryTimer");
      this.clearTimer(conn, "idleTimer");
      conn.state = "idle";
    }
    const closed = new EmberError("closed", "client closed");
    // With the plugins' `retry` calls in flight (their outcome ignored: queued again, it is refused as `closed`).
    for (const p of [...this.pending.splice(0), ...(this.rt ?? [])]) ((p as Pending).reject ?? p)(closed);
    this.pendingByMid.clear();
    this.rumMutAt.clear();
    for (const s of this.lingering) clearTimeout(s.graceTimer);
    this.lingering.clear();
    for (const off of this.syncOffs.splice(0)) {
      try {
        off();
      } catch {
        /* closing anyway */
      }
    }
    for (const s of this.subs.values()) {
      const off = s.unwatchLocal;
      s.unwatchLocal = undefined;
      try {
        off?.();
      } catch {
        /* closing anyway */
      }
    }
    // After the sockets above: their last frames (acks) reach the leader before this tab leaves (or stops leading).
    this.tabs?.close();
    const offline = this.offline;
    if (offline?.close) void Promise.resolve().then(() => offline.close!()).catch(() => undefined);
    this.flushSnapshots();
    this.emitState();
  }

  /**
   * The snapshot cache, written now with every confirmed value's current version: a patch moves the version of every
   * value on its socket (they are current as of it), but only changed values were stored. `touch` updates the version
   * of a value the cache holds (the same object) without writing the value. Then `resume` after a reload starts from
   * the newest version the client knew, which the shard's change log still covers.
   */
  private flushSnapshots(): void {
    const snaps = this.snapshots;
    if (!snaps) return;
    const now = Date.now();
    if (snaps.touch) {
      for (const sub of this.subs.values()) {
        if (!sub.confirmed || !sub.owner || !sub.epoch || sub.ik === undefined || sub.error || sub.awaitingReply) continue;
        try {
          snaps.touch(sub.owner.key, sub.key, { value: sub.confirmed.value, version: sub.version, epoch: sub.epoch, ik: sub.ik, at: now });
        } catch {
          /* best effort */
        }
      }
    }
    try {
      snaps.flush?.();
    } catch {
      /* best effort */
    }
  }

  /** Resolves when the offline StorageAdapter (if any) has written everything handed to it so far. */
  async flushStorage(): Promise<void> {
    await this.init;
    await this.offline?.flush?.();
  }

  // ---------------------------------------------------------------------------------------------- auth

  /**
   * Replace the token source (sign in / out / switch user). Open sockets re-auth (`{t:"auth"}`) in place, and mutations wait
   * until the shard has taken the new token. `undefined` is a sign-out, for offline storage too: not for a session that is
   * still loading.
   *
   * **Say whose the new source is when you know it.** The client does not until the source answers. With neither option it
   * may be the same user's: what is subscribed stays and is kept up to date, and is given to what subscribes meanwhile. If it
   * then answers for another user, the values of the one before were on the screen until that moment. A mutation called
   * before that answer runs as whom it is for.
   */
  setAuth(
    fetcher: AuthTokenFetcher | undefined,
    options?: {
      /**
       * The source is another one, and who is signed in is not (another active organization, a session that says something
       * new). What is on the screen stays, and calls wait for the new source's token, as they always do. Only what the new
       * claims change starts over. It is checked: when the source answers for somebody else, or for nobody, everything of
       * the one before goes then. It counts for nothing where nothing can be checked (no token yet, one that does not say
       * whose it is, a refused one).
       */
      samePerson?: boolean;
      /**
       * The source is of somebody else than the one before, with no sign-out in between. That one's values leave the screen
       * now, and nobody is given them while the new source is asked. Nothing is signed out: what is asked meanwhile waits
       * for the new token. If it turns out to be the same person after all, the values are read again. It goes before
       * `samePerson`.
       */
      otherPerson?: boolean;
    },
  ): void {
    const other = !!fetcher && options?.otherPerson === true;
    if (fetcher && options?.samePerson && !other && this.renewsWith(fetcher)) return;
    this.renewing = false;
    // A source replacing one in use may answer for someone else: until its token says who, the stored identity is not
    // who local queries run as. (The first source of a client built without one keeps the last session's, as `auth`.)
    const inUse = this.authFetcher !== undefined || this.tokenSeen;
    const replaced = !!fetcher && (inUse || other);
    // An anonymous session that already sent requests (no source yet) and now signs in also changes identity. So does
    // somebody else than the one whom offline storage remembers: what caches the client's results shows that one's.
    const announce = inUse || other || this.answeredAs !== undefined;
    // From then on no serialized (server-rendered) entry is anyone's: not the anonymous session's either, while the
    // new token is on its way. Only a client that never established a session keeps them unbound.
    if (announce) this.serializedOwner = null;
    this.authFetcher = fetcher;
    this.answeredAs = undefined;
    this.authGen++;
    const tellChannels = this.chans.pause();
    if (replaced) this.storedCurrent = false;
    // Listener-free subscriptions waiting out `unsubscribeGraceMs` hold the previous identity's value: a listener of
    // the new one must not be handed it (offline nothing would replace it). They end now, timers and all.
    this.identityChanged(true);
    if (this.tokenKnown) this.tokenBefore = this.token;
    this.token = null;
    const emptied = fetcher && !other ? undefined : this.chans.known();
    this.tokenKnown = false;
    this.tokenError = null;
    this.tokenInFlight = null;
    this.refreshMisses = 0;
    this.limited = undefined;
    // (Nor is a question owed to the source before: this one is asked now.)
    this.refreshOwed = false;
    // The new source answers for itself: it may well give the token refused before (accepted since).
    this.refused = null;
    // Hydrated values belong to the request that rendered them: not to whoever signs in now.
    this.hydrated.clear();
    if (other) {
      // As at a sign-out, but that nobody is told of one: what is asked, a `fromAuth` shard too, waits for the new source.
      this.tokenBefore = null;
      this.dropOthers(null);
    }
    if (!fetcher) {
      this.sourceAnswered(null);
      this.tokenBefore = null;
      this.px?.session?.("signOut");
      // Sign-out: nothing of anyone stays cached on the device.
      try {
        this.snapshots?.clear();
      } catch {
        /* best effort */
      }
      this.settingAuth = true;
      try {
        const named = this.storedIdentity !== null;
        this.rememberIdentity(null);
        // Told also when the storage remembers nobody: what a token did not say whose it was goes there, and what is on
        // the screen of it.
        if (!named) {
          this.storeIdentity(null);
          this.rereadLocal();
        }
        this.keepUser(null);
      } finally {
        this.settingAuth = false;
      }
      // Signed out: `fromAuth` subscriptions have no shard any more. (A new fetcher keeps them where they are until
      // its token is known.)
      this.emitClaims();
      this.recomputeLayers();
    }
    // Local values read for the previous identity leave the screen; read again once the new one is known.
    if (replaced) this.rereadLocal();
    // Nor do the optimistic values of that one's calls stay, also where nothing else was on the screen.
    if (other) this.recomputeLayers();
    tellChannels();
    emptied?.();
    void this.reauthAll();
    // Nothing waits for the source before: it may never answer, and its answer is nobody's here.
    for (const end of this.sourceReplaced) end();
    for (const conn of this.conns.values()) {
      conn.revokedRetry?.done("sent");
      if (conn.freshNext) {
        conn.freshNext = false;
        this.restart(conn);
      }
    }
    this.waitNoMore();
    // Whose a mutation is that was called before that source first answered, nobody can say any more.
    for (const p of [...this.pending]) if (p.unnamed) this.drop(p);
    if (announce) this.emitIdentityChange(fetcher && "identityChanged");
    this.authMoved();
  }

  /**
   * The source is asked again in place, by another function: to all but the calls that wait for its token it is the same
   * one (`authGen` stays), so an answer for somebody else is handled as any source's that changes its mind.
   */
  private renewsWith(fetcher: AuthTokenFetcher): boolean {
    const now = this.tokenInUse();
    if (!now || opaque(now) || now === this.refused) return false;
    this.renewing = true;
    this.authFetcher = fetcher;
    this.tokenBefore = now;
    this.token = null;
    this.tokenKnown = false;
    this.tokenInFlight = null;
    this.limited = undefined;
    // What the function before still says is not used: who waits for it is given this one's answer.
    this.tokenApplied = this.tokenSeq;
    for (const over of [...this.overtaken]) over();
    void this.reauthAll();
    this.waitNoMore();
    this.authMoved();
    return true;
  }

  /** The token in use: the one before, while the same person's next one is on its way (`samePerson`). */
  private tokenInUse(): string | null {
    return this.renewing ? this.tokenBefore! : this.token;
  }

  /** Whether it is known who is signed in, or that nobody is. */
  private whoKnown(): boolean {
    return this.tokenKnown || this.renewing || !this.authFetcher;
  }

  private authMoved(): void {
    if (this.authWatchers) this.tell(this.authWatchers);
  }

  /** The server refused `token`, and there is no newer one to send. (One replaced since says nothing of the one in use.) */
  private refuse(token: string | null | undefined): void {
    if (!token || token !== this.token) return;
    if (opaque(token) && token !== this.refused) this.opaqueEra++;
    this.refused = token;
    // Held past its `exp`, as if it had just been made: the clock was right (`tokenEnd`). The next one is asked for.
    const exp = jwtExp(token);
    if (exp !== null && exp * 1000 <= Date.now() && !this.expired()) {
      this.lasts = { token, end: exp * 1000 };
      this.armRefresh(token);
    }
    this.authMoved();
  }

  /** The last token the server said it takes. */
  private lastAccepted: string | null | undefined;

  /** The server accepted `token`: if it had refused it before, it does no more, and the sockets it was refused on get it again. */
  private accepted(token: string | null | undefined): void {
    this.lastAccepted = token;
    if (!token || token !== this.refused) return;
    // One that a socket keeps refusing (HTTP takes it) is not sent to it at every call.
    for (const { tokenRefused, bad } of this.conns.values()) if (tokenRefused && bad?.token === token && Date.now() < bad.until) return;
    this.refused = null;
    this.giveToken();
    this.authMoved();
  }

  /** Same as `setAuth(undefined)`: open sockets send `{t:"auth", token:null}` and get fresh anonymous snapshots. */
  clearAuth(): void {
    this.setAuth(undefined);
  }

  /**
   * The fetcher's token, one fetch in flight at a time. `fresh` (a refusal as revoked) never joins a plain fetch in
   * flight (it may answer a token from before the revocation); a plain fetch joins either. `refused`: the token that a
   * fresh one is asked in place of. `retry`: a socket's own try, which leaves the question of a wait to a call (`limited`).
   */
  private fetchToken(fresh = false, refused = this.token, retry = false): Promise<string | null> {
    if (!this.authFetcher) {
      // A request goes out anonymously: signing in later is an identity change.
      this.answeredAs ??= "anon";
      return Promise.resolve(null);
    }
    if (this.tokenInFlight && (!fresh || this.tokenInFlightFresh)) return this.tokenInFlight;
    // Rate limited: it is not asked before the time it said. What it gave last holds meanwhile (null too: signed out), also
    // in place of an older one that was refused.
    let waits = this.sourceWait() > 0;
    if (waits && (!fresh || this.token !== refused) && this.holds()) return Promise.resolve(this.token);
    const { limited } = this;
    const again = limited?.fresh === true;
    if (!waits) this.limited = undefined;
    else {
      limited!.fresh ||= fresh;
      if (limited!.call && !retry) waits = limited!.call = false;
    }
    // The question that had no answer is asked again as it was: a source that keeps its token gives the revoked one to a
    // plain question. (Not for any refused token: one that only expired is no reason for a fresh one.)
    if (!waits) fresh ||= again;
    const gen = this.authGen;
    const fetcher = waits ? () => Promise.reject(this.limited!.error) : this.authFetcher;
    // (The failure is the one that was told: `sourceFailed`.)
    const seq = waits ? this.tokenSeq : ++this.tokenSeq;
    let p: Promise<string | null> | null = null;
    // A fetcher that throws synchronously settles `p` before it is stored: it must not stay in flight.
    let settled = false;
    p = (async () => {
      try {
        // Called with no argument unless fresh: a fetcher written before the option sees what it always saw.
        const said = fresh ? fetcher({ fresh: true }) : fetcher();
        const t = (await (isThen(said) ? this.unlessOvertaken(said) : said)) ?? null;
        // A fetch started later answered first (a fresh one overtaking a plain one): its token stays.
        if (gen === this.authGen && seq > this.tokenApplied) {
          this.tokenApplied = seq;
          if (fresh) this.freshApplied = seq;
          const changed = !this.tokenKnown || this.token !== t;
          const before = this.renewing ? this.tokenBefore! : null;
          // Such a user is gone, and to `rememberIdentity` nobody was there: what they stored goes, as with `setAuth(undefined)`.
          // (Also when another source says so: whom the one before it had named.)
          const out = !t && opaque((this.tokenKnown ? this.token : this.tokenBefore) ?? null);
          if (!this.tokenKnown) this.sourceAnswered(t);
          // (Another token that does not say who it is: taken for a renewal, as `sendAuth` does.)
          else if (this.token && ownerKey(this.token) !== ownerKey(t) && !(opaque(this.token) && opaque(t))) this.dropOthers(t);
          if (changed) this.refreshMisses = 0;
          // A refresh was due (or overdue) and the fetcher had nothing newer: back off before asking again.
          else if (t && this.refreshDue(t)) this.refreshMisses++;
          // It answers the call that asked in the wait. (Of a question from before the wait only another token counts: not the
          // one that a fresh token was wanted in place of. Refused too, it is asked for afresh again.)
          if (this.limited === limited) this.limited = undefined;
          else if (changed && this.limited) this.limited.fresh = false;
          this.renewing = false;
          this.token = t;
          if (t) this.lasts = { token: t, end: tokenEnd(t, (this.options.refreshAuthBeforeExpiryMs ?? 30_000) || 0, this.lasts) };
          const emptied = changed ? this.chans.known() : undefined;
          this.tokenKnown = true;
          this.tokenSeen = true;
          this.tokenError = null;
          this.armRefresh(t);
          const id = t ? jwtIdentity(t) : null;
          if (!t || id) this.rememberIdentity(id);
          else this.forgetStored();
          if (out) {
            this.storeIdentity(null);
            this.rereadLocal();
          }
          this.keepUser(id);
          if (changed) this.recomputeLayers();
          // Sockets that run as someone else since (the source answers for another user, or for nobody), or whose
          // token was refused, get it now: before anyone is told, so nothing said of it is ahead of them.
          if (changed) this.giveToken();
          emptied?.();
          // `fromAuth` stores follow the token's claim (another active org moves them).
          if (changed) this.emitClaims();
          if (before && t && sameKnown(before, t) && accessKey(before) !== accessKey(t)) this.tell(this.accessListeners);
        } else if (gen === this.authGen) {
          // Overtaken (a fresh fetch started later answered first): the newer token is the answer, so no caller sends
          // this older one (possibly from before a revocation) after it. (Or the source is another function by now.)
          return this.tokenKnown ? this.token : this.fetchToken(fresh);
        }
        return t;
      } catch (e) {
        // (A fresh one is still owed also when another token came meanwhile, and was refused too.)
        if (gen === this.authGen && !waits) this.limit(e, fresh && (this.token === refused || !this.holds()), again);
        if (gen === this.authGen && !this.tokenKnown) {
          this.tokenError = e instanceof Error ? e : new Error(String(e));
          queueMicrotask(() => this.emitClaims());
          // Mutations, subscriptions and channels wait to know who they run as: asked again (with the backoff). So does a
          // subscription that is live as the user before, and one that has no shard until the token names it.
          if (this.renewing || this.claimListeners.size || this.pending.some((p) => p.held) || [...this.conns.values()].some((c) => c.authRefused?.size || (c.ready && c.qids.size) || this.chans.has(c.shard))) this.retrySource(!waits);
        } else if (gen === this.authGen && this.token) {
          // A renewal that failed is asked for again (with the backoff), not only once a request is refused.
          if (!waits) this.refreshMisses++;
          this.armRefresh(this.token);
        }
        throw e;
      } finally {
        settled = true;
        if (this.tokenInFlight === p) this.tokenInFlight = null;
        this.authMoved();
      }
    })();
    if (!settled) {
      this.tokenInFlight = p;
      this.tokenInFlightFresh = fresh;
      if (fresh) this.authMoved();
    }
    return p;
  }

  /** What a source says, or nothing as soon as it is replaced for the same person: it may never answer. */
  private unlessOvertaken(said: Promise<string | null | undefined>): Promise<string | null | undefined> {
    return new Promise((resolve, reject) => {
      const over = () => resolve(null);
      this.overtaken.add(over);
      const done = () => void this.overtaken.delete(over);
      said.then((t) => (done(), resolve(t)), (e) => (done(), reject(e)));
    });
  }

  private emitClaims(): void {
    this.tell(this.claimListeners);
  }

  /**
   * @internal `cb` runs when the source set with `samePerson` has answered, and its token grants something else than the one
   * before (another organization, a role). For caches outside the client: what they hold was read with the other claims.
   */
  onAccessChange(cb: () => void): () => void {
    this.accessListeners.add(cb);
    return () => void this.accessListeners.delete(cb);
  }

  /** Calls every listener; one that throws is reported, and stops neither the others nor the client. */
  private tell(listeners: ReadonlySet<() => void>): void {
    for (const l of [...listeners]) {
      try {
        l();
      } catch (e) {
        this.report(e instanceof EmberError ? e : new EmberError("listener_error", (e as Error).message), {});
      }
    }
  }

  /**
   * The shard of a `fromAuth` function from the current token's claim (read from the JWT payload, not verified: the
   * shard checks it): its name; an error when it cannot be told (signed out, an opaque token, no such claim); or
   * undefined while the token is being fetched (`settled`: the fetch already ran, so that is an error too).
   */
  private claimShard(fn: string, spec: ShardSpec & { fromClaim: string }, settled = false): string | EmberError | undefined {
    const where = `${fn} runs in the "${spec.kind}" shard of the signed-in identity's ${spec.fromClaim} claim`;
    const pass = `pass { shard: "${spec.kind}:<key>" }`;
    const data = { kind: spec.kind, claim: spec.fromClaim };
    if (!this.authFetcher || (this.tokenKnown && !this.token)) return new EmberError("Unauthenticated", `${where}: not signed in`, { ...data, reason: "signed_out" });
    if (!this.tokenKnown) {
      const failed = this.tokenError;
      if (settled || (failed && !this.renewing)) {
        // Calls fetch again (`awaitsToken`); stores keep the error until a fetch succeeds (connect, refresh, setAuth).
        return new EmberError("auth_failed", `${where}, and the auth token could not be fetched${failed ? `: ${failed.message}` : ""}`, { ...data, reason: "no_token" });
      }
      // (One that failed is asked again by itself, `retrySource`.)
      if (!failed) void this.fetchToken().catch(() => undefined);
      return undefined;
    }
    const payload = jwtPayload(this.token!);
    if (!payload) return new EmberError("no_shard", `${where}, and the auth token is not a JWT (its claims cannot be read here): ${pass}`, { ...data, reason: "opaque_token" });
    const key = claimKey(payload, spec.fromClaim);
    if (key === undefined) return new EmberError("no_shard", `${where}, and the token has no ${spec.fromClaim} claim: ${pass}`, { ...data, reason: "no_claim" });
    return `${spec.kind}:${key}`;
  }

  /**
   * The shard a `fromAuth` call without `{ shard }` routes to with the token known now, else undefined (not one, or
   * the claim cannot be read). No side effects: optimistic updates use it to find the live subscription.
   */
  private currentClaimShard(ref: AnyFunctionReference, opts: ShardOptions | undefined): string | undefined {
    const spec = this.claimSpec(ref, opts);
    const token = this.tokenInUse();
    if (!spec || !token) return undefined;
    const key = claimKey(jwtPayload(token), spec.fromClaim);
    return key === undefined ? undefined : `${spec.kind}:${key}`;
  }

  /** The `fromAuth` spec of a call that names no shard (it routes by the token), else undefined. */
  private claimSpec(ref: AnyFunctionReference | undefined, opts: ShardOptions | undefined): (ShardSpec & { fromClaim: string }) | undefined {
    if (!ref || opts?.shard) return undefined;
    const spec = getFunctionShard(ref);
    return spec?.fromClaim !== undefined ? (spec as ShardSpec & { fromClaim: string }) : undefined;
  }

  /**
   * @internal Where a `fromAuth` function called without `{ shard }` runs, as the token changes (null: it is not
   * one). `watchPaginatedQuery` follows it like `watchQuery` does.
   */
  claimRoute(ref: AnyFunctionReference, opts?: ShardOptions): ClaimRoute | null {
    const spec = this.claimSpec(ref, opts);
    if (!spec) return null;
    const fn = getFunctionName(ref);
    return {
      current: () => this.claimShard(fn, spec),
      onChange: (cb) => {
        this.claimListeners.add(cb);
        return () => void this.claimListeners.delete(cb);
      },
    };
  }

  /** A call of a `fromAuth` function whose token is not known yet (never fetched, or the last fetch failed). */
  private awaitsToken(ref: AnyFunctionReference, opts: ShardOptions | undefined): boolean {
    return !!this.authFetcher && !this.tokenKnown && !!this.claimSpec(ref, opts);
  }

  /**
   * Waits for the token that names a call's shard (one that cannot be had: `shardOf` says so). With `samePerson` it is known
   * who calls, and the claim of somebody else is not where their call goes.
   */
  private async tokenOfCaller(): Promise<void> {
    const by = this.renewing ? this.tokenBefore! : null;
    await this.fetchToken().catch(() => null);
    if (by && this.token && !sameKnown(by, this.token)) throw new EmberError("identity_changed", "the signed-in identity changed before the call was sent", undefined, { outcome: "rejected" });
  }

  /** `shardOf`, after the token when a `fromAuth` function needs its claim and it is not known yet (else right away). */
  private shardOrWait(opts: ShardOptions | undefined, ref: AnyFunctionReference, args: unknown): string | Promise<string> {
    if (this.awaitsToken(ref, opts)) return this.tokenOfCaller().then(() => this.shardOf(opts, ref, args));
    return this.shardOf(opts, ref, args);
  }

  /** Whom the current token answers for (`ownerKey`), once the fetcher answered; undefined before. */
  private currentOwner(): string | undefined {
    if (!this.authFetcher) return "anon";
    return this.tokenKnown ? ownerKey(this.token) : undefined;
  }

  /**
   * Who a queued mutation is recorded as: the current token's subject, else the one stored by the last session (not the
   * user of a source replaced since: nobody, until the new one says whose it is).
   */
  private localIdentity(): LocalIdentity | null {
    return (this.token && jwtIdentity(this.token)) || (this.storedCurrent ? this.storedIdentity : null);
  }

  /** The snapshot cache without what it holds of `id`. */
  private uncache(id: LocalIdentity): void {
    try {
      this.snapshots?.clear(identityCacheKey(id));
    } catch {
      /* best effort */
    }
  }

  /** Remembers who is signed in (null: nobody, or a token that does not say) for a start before the source answers. */
  private keepUser(id: LocalIdentity | null): void {
    const last = this.lastUser;
    if (this.offline || (last !== undefined && (last && id ? sameIdentity(last, id) : last === id))) return;
    this.lastUser = id;
    // (After the one stored before was read.)
    void this.init
      .then(() => this.lastUser === id && this.storage.setLastUser?.(id && { subject: id.subject, ...(id.issuer !== undefined && { issuer: id.issuer }) }))
      .catch(() => undefined);
  }

  /**
   * The hash of `token` that a stored mutation is recorded under. Made at once: a record never waits for it, so whose it
   * is stands in storage as soon as it is known here, and is never judged without it.
   */
  private hashOf(token: string): string {
    const { hashes } = this;
    let hash = hashes.get(token);
    if (hash === undefined) {
      hashes.set(token, (hash = hashToken(token)));
      if (hashes.size > 4) hashes.delete(hashes.keys().next().value!);
    }
    return hash;
  }

  /** `p` was called, or goes out, under `token`: what its record says of it when that is no user's name. */
  private recordUnder(p: Pending, token: string | null): void {
    const { record } = p;
    delete record.lastUser;
    if (opaque(token)) record.tokenHash = this.hashOf(token);
  }

  /**
   * Who local queries run as: the current token's subject, else the stored identity while it is the current source's
   * (`storedCurrent`); undefined when not known (a replaced source with no token yet, or an opaque one).
   */
  private localQueryIdentity(): LocalIdentity | null | undefined {
    const id = this.token ? jwtIdentity(this.token) : null;
    if (id) return id;
    return this.storedCurrent ? this.storedIdentity : undefined;
  }

  /**
   * Local values read under an identity that is no longer the client's: off the screen, and read again (or not).
   * Every unconfirmed subscription reads again, also one with nothing local yet: a read still in flight was for the
   * previous identity (its answer is dropped), so without this one nothing would read for the new identity.
   */
  private rereadLocal(): void {
    const all = [...this.subs.values()].filter((s) => !s.confirmed);
    const changed = all.filter((s) => s.local);
    for (const sub of all) {
      this.dropLocal(sub);
      sub.resumeBase = undefined;
    }
    // All of them before the first is read again: that one's listeners may look at the others.
    if (changed.length) this.recompute(changed);
    for (const sub of all) this.reloadLocal(sub);
  }

  private storeIdentity(id: LocalIdentity | null): void {
    const offline = this.offline;
    if (!offline?.setIdentity) return;
    // (Handed over now: what is read after this comes after it in the storage's queue.)
    void (async () => offline.setIdentity!(id))().catch(() => undefined);
  }

  /** The source answered with a token that does not say who it is: nothing runs as the user stored before any more. */
  private forgetStored(): void {
    this.identityTold = true;
    // It named somebody before: caches outside the client are not this one's, whoever that is.
    const named = this.answeredAs !== undefined && this.answeredAs !== UNSAID && this.answeredAs !== "anon";
    if (named) {
      this.answeredAs = UNSAID;
      this.identityChanged(true);
    }
    if (this.storedIdentity) {
      this.storedIdentity = null;
      this.rereadLocal();
      this.storeIdentity(null);
    }
    // (Last: a mutation that a listener calls is not of the one before.)
    if (named) this.emitIdentityChange("identityChanged");
  }

  private rememberIdentity(id: LocalIdentity | null): void {
    this.identityTold = true;
    // Hydrated values are the first identity's the client learns (the one the server rendered for, normally), and
    // nobody else's: a fetcher that now answers for someone else does not hand them over (nor `dehydrate()`).
    const owner = id ? identityCacheKey(id) : "anon";
    // The source answered before for someone else (anonymous included: it answered null, now a user's token): caches
    // outside the client hold the previous one's. Its first answer is not a change (setAuth told already, if it was).
    const switched = this.answeredAs !== undefined && this.answeredAs !== owner;
    this.answeredAs = owner;
    // setAuth emits once, at its end (and told plugins of a sign-out itself)
    const tell = () => switched && !this.settingAuth && this.emitIdentityChange(id ? "identityChanged" : "authExpired");
    if (this.serializedOwner === undefined) this.serializedOwner = owner;
    else if (this.serializedOwner !== owner) this.serializedOwner = null;
    for (const [key, h] of this.hydrated) {
      if (h.owner === undefined) h.owner = owner;
      else if (h.owner !== owner) this.hydrated.delete(key);
    }
    // Called with the current source's answer: the stored identity is (or now becomes) who it answers for.
    const suspended = !this.storedCurrent;
    this.storedCurrent = true;
    const prev = this.storedIdentity;
    // Signed out: nothing of the user before stays cached on the device (`setAuth(undefined)` empties it all).
    const out = id ? null : (prev ?? this.lastUser);
    if (out) this.uncache(out);
    if (prev === id || (prev && id && prev.subject === id.subject && prev.issuer === id.issuer)) {
      tell();
      // A replaced source answered (maybe after a failed fetch) for the same user: local reads were suspended until it
      // said who it is (a failed one read nothing); they start again. A plain refresh did not suspend them: nothing.
      if (suspended) this.rereadLocal();
      if (id) this.dropForeign(id);
      return;
    }
    this.storedIdentity = id;
    // The same fetcher now answers for someone else (or for nobody): what waits out its grace was not theirs.
    this.identityChanged(!!prev);
    // (After it: a query asked by a listener is the new identity's.)
    tell();
    this.dropValues((s) => !!s.owner?.identity && s.owner.key !== owner);
    // A local value read for the previous identity is not this one's: read again (or nothing) under the new one.
    this.rereadLocal();
    // (Last: it calls the listeners, and nothing of the user before may be left.)
    if (id) this.dropForeign(id);
    this.storeIdentity(id);
  }

  /** What the server computed for the user before is not this one's: off the screen now, not when the next value comes. */
  private dropValues(theirs: (s: Sub) => boolean): void {
    const changed = [...this.subs.values()].filter((s) => s.confirmed && theirs(s));
    for (const s of changed) Object.assign(s, { confirmed: null, owner: undefined, epoch: null, ik: undefined, version: 0, resumeOffered: undefined });
    if (changed.length) this.recompute(changed);
  }

  /**
   * The first answer of a source: what was called before it is this user's. Tokens that do not say whose they are
   * cannot be told apart by their user: only the very same one keeps the values of the source before.
   */
  private sourceAnswered(token: string | null): void {
    const id = token ? jwtIdentity(token) : null;
    for (const p of this.pending) {
      if (!p.unnamed || p.by!.gen !== this.authGen) continue;
      p.unnamed = false;
      p.by!.token = token;
      p.record.identity = id;
      this.recordUnder(p, token);
      // (One a plugin still seals is stored after that.)
      if (!p.turn) this.store(p.record);
    }
    const before = this.tokenBefore;
    this.tokenBefore = undefined;
    if (before && !sameKnown(before, token ?? "")) this.dropOthers(token);
  }

  /**
   * The source names somebody else than before: off the screen with what is not theirs, nor a visitor's. Also with what
   * nobody has said whose it is (a server render that the shard has not answered for, a token that does not say): it was
   * for who was there before.
   */
  private dropOthers(token: string | null): void {
    const key = tokenOwner(token)?.key;
    this.dropValues((s) => !s.owner || (s.owner.identity !== null && s.owner.key !== key));
    // Nor is what was rendered for them, and is not on the screen yet, the next one's.
    this.serializedOwner = null;
    for (const [k, h] of this.hydrated) if (!h.owner || h.owner !== key) this.hydrated.delete(k);
  }

  /** The token is inside its refresh window (`refreshAuthBeforeExpiryMs` before `exp`, or past it). */
  private refreshDue(token: string): boolean {
    const before = this.options.refreshAuthBeforeExpiryMs ?? 30_000;
    const end = before === false ? null : this.endOf(token);
    return end !== null && end - (before as number) <= Date.now();
  }

  /** When `token`, the current one, ends (`lasts`). */
  private endOf(token: string | null): number | null {
    return token && token === this.lasts?.token ? this.lasts.end : null;
  }

  /** The current token has ended. */
  private expired(): boolean {
    const end = this.endOf(this.token);
    return end !== null && end <= Date.now();
  }

  private armRefresh(token: string | null): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    this.refreshTimer = null;
    const before = this.options.refreshAuthBeforeExpiryMs ?? 30_000;
    if (!token || this.closed) return;
    const end = before === false ? null : this.endOf(token);
    // Rate limited: whoever asked wanted another one than this, so the source is asked again as soon as it may be (also
    // where no token is renewed ahead of time).
    const waits = this.sourceWait() > 0;
    if (end === null && !waits) return;
    // Same token again from a due refresh (a fetcher caching it until closer to `exp`): 2 s, 4 s, ... up to 30 s,
    // instead of asking every second; a new token resets it.
    this.askLater(Math.max(1_000, this.refreshBackoff(), waits ? 0 : end! - Date.now() - (before || 0)));
  }

  private refreshBackoff(): number {
    return Math.max(this.sourceWait(), this.refreshMisses > 0 ? this.missDelay() : 0);
  }

  private missDelay(): number {
    return Math.min(REFRESH_BACKOFF_MAX_MS, 1_000 * 2 ** this.refreshMisses);
  }

  /**
   * What the source failed with may ask for a wait. (Of two questions that overlapped, the longest one stands.) A 429 that
   * names no time, for a revoked token: the backoff's, since nothing else would ask again before that token is to be renewed
   * once the sockets have given up (`revokedDelay`). So does whatever its next questions fail with (`again`).
   */
  private limit(error: unknown, fresh: boolean, again: boolean): void {
    const is429 = isRateLimited(error);
    const said = is429 ? error.data?.retryAfterMs : undefined;
    const own = said === undefined && fresh && (is429 || again);
    // (Whole ms, as timers and the clock are: "10.0005" seconds would end after a timer for them.)
    const ms = own ? this.missDelay() : Math.min(MAX_SOURCE_WAIT_MS, Math.ceil(Number(said ?? 0)));
    const left = this.sourceWait();
    fresh ||= left > 0 && this.limited!.fresh;
    // (One call in each wait: the one that asked in this wait does not let the next one ask.)
    if (ms > left) this.limited = { until: Date.now() + ms, ms, error, fresh, call: own && !left };
    else if (left) this.limited!.fresh = fresh;
  }

  /** The sockets that waited with a source replaced since: by their own backoff again, or as soon as the new one answers. */
  private waitNoMore(): void {
    for (const conn of [...this.conns.values()]) {
      if (conn.state !== "waiting" || !conn.forSource) continue;
      this.scheduleRetry(conn);
      conn.forSource = true;
    }
  }

  /**
   * How long the source is not to be asked yet. Whoever is turned away meanwhile, or given the token there is, does not ask
   * again. So while it is `limited` and somebody needs another token, there is a timer for the end of the wait
   * (`refreshTimer`, or the `retryTimer` of a socket that has none), or the question is owed (`refreshOwed`). A timer that
   * wakes before that end (they do by a ms, and the clock may be set back) is set again for the rest: `askDue`, `retryIn`.
   */
  private sourceWait(): number {
    if (!this.limited) return 0;
    const left = this.limited.until - Date.now();
    // (More than was asked for: the device's clock was set back.)
    return left > 0 && left <= this.limited.ms ? left : 0;
  }

  /** What the source said last still goes: it has not ended, and the server did not refuse it. */
  private holds(): boolean {
    return this.tokenKnown && !this.expired() && (!this.token || this.token !== this.refused);
  }

  private retrySource(missed: boolean): void {
    if (this.refreshTimer) clearTimeout(this.refreshTimer);
    if (missed) this.refreshMisses++;
    this.askLater(this.refreshBackoff());
  }

  private askLater(delay: number): void {
    if (delay > 2 ** 31 - 1 || this.closed) return;
    this.refreshTimer = setTimeout(() => {
      this.refreshTimer = null;
      this.askDue();
    }, delay);
  }

  /** The source is to be asked now, unless it still said not to. */
  private askDue(): void {
    const rest = this.sourceWait();
    if (rest) {
      if (!this.refreshTimer) this.askLater(rest);
    }
    // A retry waits for the network and the screen (`onConnectivity`).
    else if (this.refreshMisses && (this.hidden || !this.online)) this.refreshOwed = true;
    else void this.reauthAll();
  }

  /** Fetch a token and send it on every open socket (`{t:"auth"}`; `token: null` when there is none: sign out). */
  private async reauthAll(): Promise<void> {
    const asked = this.fetchToken();
    const seq = this.tokenSeq;
    try {
      await asked;
    } catch (e) {
      this.sourceFailed(seq, `auth token fetch failed: ${(e as Error).message}`);
      return;
    }
    this.giveToken(true);
    this.authMoved();
  }

  /** `onError` hears of a failure of the token source once, whatever shared that fetch. */
  private sourceFailed(seq: number, message: string): void {
    if (seq === this.failureTold) return;
    this.failureTold = seq;
    this.report(new EmberError("auth_failed", message), {});
  }

  /** The current token to every socket that is behind it; `renew`: also to those with an older one of the same access. */
  private giveToken(renew = false): void {
    if (this.authFetcher && !this.tokenKnown) return;
    for (const conn of [...this.conns.values()]) {
      if (conn.ready) {
        this.giveTo(conn, renew);
        this.sendHeld(conn);
      }
      // On its way with a token asked of a source replaced since: it starts over. (One of this source: its `hello`
      // carries the token of then, and `onReady` looks again. No restart, so a source that changes its mind at every
      // call cannot keep the sockets from ever opening.)
      else if ((conn.ws || conn.state === "connecting") && conn.startGen !== this.authGen) this.restart(conn);
      // The app keeps the one before from the shard, not this one maybe: no waiting for the retry. (One that is connecting
      // opens with it. And the tries still count: a source whose tokens all differ would else put an end to the backoff.)
      else if (conn.state !== "connecting" && this.reopens(conn)) this.restart(conn, conn.attempt);
      // It waited for the source, which has answered. (The Worker's own wait goes on.)
      else if (conn.state === "waiting" && conn.forSource) {
        if (this.heldFor(conn)) this.scheduleRetry(conn);
        else this.restart(conn, conn.attempt);
      }
      // The refusal was said to the source before, and this one's token is of the same user: it is theirs too, until the next try.
      else if (conn.state === "waiting" && conn.shut && conn.shut.gen !== this.authGen) this.keptOut(conn, conn.shut);
    }
  }

  /** What the app keeps from the shard is said so, in place of a value: a cached one too. */
  private keptOut(conn: Conn, shut: NonNullable<Conn["shut"]>): void {
    shut.gen = this.authGen;
    for (const sub of this.shardSubs(conn.shard)) {
      if (!sub.confirmed && sub.local) this.forgetCached(sub);
      sub.error = shut.error;
      this.recompute([sub]);
    }
  }

  /** Whether the token of now may reach a shard that refused the one before (or had it wait). */
  private reopens({ shut, hold }: Conn): boolean {
    const before = (shut ?? hold)?.token;
    if (before === undefined || (this.authFetcher && !this.tokenKnown)) return false;
    return shut?.ended ? this.token !== before : accessKey(this.token) !== accessKey(before);
  }

  /** The source was replaced, and the socket has not got the new one's token yet: what it gets and says is not theirs. */
  private foreign(conn: Conn): boolean {
    return conn.authGen !== this.authGen;
  }

  /** The socket does not run with what the current token grants: another source's, or another user's or claims'. */
  private behind(conn: Conn): boolean {
    return this.foreign(conn) || accessKey(conn.lastToken ?? null) !== accessKey(this.token);
  }

  private giveTo(conn: Conn, renew: boolean): void {
    if (this.authFetcher && !this.tokenKnown) return;
    const token = this.token;
    const again = conn.tokenRefused === true && token !== null && token !== this.refused;
    const moved = accessKey(conn.lastToken ?? null) !== accessKey(token);
    if (again || moved || (renew && conn.lastToken !== token)) {
      // Acks of the identity being replaced go first: after the `auth` frame the shard would look for them under the
      // new one.
      if (moved) this.flushAcks(conn);
      this.sendAuth(conn, token);
    } else if (this.foreign(conn)) {
      // The new source's token is the one it has.
      conn.authGen = this.authGen;
      if (conn.claims?.error) this.chans.keepOut(conn.shard, conn.claims.error);
      else this.chans.onAuth(conn.shard);
      this.sendRefused(conn);
      this.askAgain(conn);
    }
  }

  /**
   * The socket goes on as the same user, whose values were taken away meanwhile (signed out and in again in one turn, as
   * a provider that mounts again does): the shard sent them already, and would only send what changes.
   */
  private askAgain(conn: Conn): void {
    const lost = (s: Sub) => !s.confirmed && !s.error && s.awaitingReply === false;
    if ([...conn.qids.values()].some(lost)) for (const sub of this.takeSubs(conn, lost)) this.sendSub(conn, sub);
  }

  /** The tag of the frames that arrive: who the socket was last told to run as. */
  private connIdentityKey(conn: Conn): string {
    // The identity and every claim that may grant access (an `org`, roles): a token for the same user in another
    // org is another key, so its frames are stale; a renewal (only `exp`/`iat`/`nbf`/`jti` move) keeps the key.
    return accessKey(conn.lastToken ?? null);
  }

  /** The shard said that the socket runs as who is signed in now: only then does a write go on it. */
  private runs(conn: Conn): boolean {
    return !this.foreign(conn) && (!this.authFetcher || this.tokenKnown) && ownerKey(conn.as ?? null) === ownerKey(this.token);
  }

  /**
   * A frame that every runtime refuses by its qid, and does nothing else with (a `sub` of a function that is not there):
   * what the shard said before that answer is about the frames before this one.
   */
  private marker(conn: Conn): string {
    const qid = this.nextQid();
    this.send(conn, { t: "sub", qid, fn: "$auth", args: {} });
    return qid;
  }

  private sendAuth(conn: Conn, token: string | null): void {
    // Whose the socket is for certain (undefined: an `auth` has no answer yet).
    const was = conn.next ? undefined : (conn.as ?? null);
    const renewal = !!was && !!token && !opaque(was) && sameOwner(was, token);
    // Another token of the same source that says nothing of its user: taken for a renewal as far as its values go. Not
    // for writes: they wait for its answer, and refused it leaves nobody.
    const kept = renewal || (opaque(was) && opaque(token) && !this.foreign(conn));
    if (!this.authFetcher || this.tokenKnown) conn.authGen = this.authGen;
    // Another user (or nobody): the subscriptions end before the `auth` and start again after it, under new qids. So
    // what the shard sent for the user before and is still on its way belongs to no subscription, and an answer to one
    // says that the shard ran the `auth`. (From nobody they stay: the shard sends their new values itself.)
    const subs = kept || was === null ? [] : this.takeSubs(conn);
    const change = !kept && token !== null;
    // Who may read a channel may depend on any claim: another org of the same user is someone else to it.
    const [before, key] = [accessKey(conn.lastToken ?? null), accessKey(token)];
    const other = !kept || (renewal && before !== key);
    conn.fence = change && (was !== null || conn.unsure) ? this.marker(conn) : undefined;
    // Signed out first: whatever the shard then says of the token, the socket is not the user before's any more.
    const out = change && was !== null;
    conn.authSeq++;
    conn.lastToken = token;
    conn.tokenRefused = false;
    if (!kept) conn.as = null;
    if (renewal) conn.as = token;
    conn.next = renewal || token === null ? undefined : { token, seq: conn.authSeq };
    const unsure = conn.unsure;
    conn.unsure ||= token !== null;
    conn.doubt = token === null ? undefined : {};
    // The shard may refuse what went out under the token before: later mutations wait for what it says of those.
    const first = renewal ? this.pending.filter((p) => p.record.shard === conn.shard && (p.out || conn.first?.has(p))) : [];
    conn.first = new Set(first);
    const { gen } = conn;
    const claims = renewal && (other || conn.claims) ? (conn.claims ?? { runs: before, asks: [] }) : undefined;
    const watched = claims && this.chans.has(conn.shard);
    // (So that a refusal is told apart from one of the next, or of the renewals before.)
    if (watched && conn.claims) this.markClaims(conn);
    else if (watched && unsure) claims.asks.push({ mark: this.marker(conn), key: before, sent: Infinity, earlier: false, refused: 0 });
    if (out) this.send(conn, { t: "auth", token: null });
    this.send(conn, { t: "auth", token });
    // (Whether a renewed token is good, nothing else says: no write waits for it.)
    const proof = renewal && this.options.retryRefusedAuth;
    const mark = proof || watched || first.some((p) => p.out) ? this.marker(conn) : undefined;
    conn.past = mark;
    conn.proof = proof ? [mark!, token] : undefined;
    // (A tab's socket through its leader closes itself instead, for another user's.)
    if (gen !== conn.gen) return;
    if (claims) {
      const last = claims.asks.at(-1);
      if (!last || last.mark) claims.asks.push({ mark, key, sent: 1, earlier: !watched && !conn.claims && unsure === true, refused: 0 });
      else if (last.key === key) Object.assign(last, { mark, sent: last.sent + 1 });
      else Object.assign(last, { mark, key, sent: 1, earlier: true });
      claims.error = undefined;
    }
    conn.claims = claims;
    // Channels join again after it, as who the socket runs as now (a renewed token: those the shard refused; one with other
    // claims: once the shard has taken it, `claimsAnswered`).
    this.chans.onAuth(conn.shard, other);
    for (const sub of subs) this.sendSub(conn, sub);
    if (kept) this.askAgain(conn);
    // Subscriptions refused as expired while no fresh token was available: they run under this `auth` (a fresh token,
    // or signed out: no token never expires; a later sign-in re-evaluates them like every registered subscription).
    this.sendRefused(conn);
  }

  /** The socket's subscriptions, ended on it and under new qids. */
  private takeSubs(conn: Conn, which: (sub: Sub) => boolean = () => true): Sub[] {
    const subs = [...conn.qids.values()].filter(which);
    for (const sub of subs) {
      this.send(conn, { t: "unsub", qid: sub.qid });
      conn.qids.delete(sub.qid);
      sub.qid = this.nextQid();
    }
    return subs;
  }

  private sendRefused(conn: Conn): void {
    const refused = conn.authRefused;
    conn.authRefused = undefined;
    if (refused) for (const sub of refused) if (this.subs.get(sub.key) === sub && !conn.qids.has(sub.qid)) this.sendSub(conn, sub);
  }

  /**
   * The mutations that waited: for the socket's identity, for one before them (`Conn.first`), or for the storage. `from`:
   * that one can go now, or is gone: none before it is looked at again.
   */
  private sendHeld(conn: Conn, from?: Pending): void {
    const { pending } = this;
    let i = 0;
    if (from) for (let end = pending.length; i < end; ) {
      const mid = (i + end) >> 1;
      if (pending[mid]!.n < from.n) i = mid + 1;
      else end = mid;
    }
    while (i < pending.length && conn.ready && conn.looking !== true) {
      const p = pending[i]!;
      if (p.record.shard === conn.shard) {
        if (p.n > (conn.first?.values().next().value?.n ?? Infinity)) return;
        if (p.held) this.sendMut(conn, p);
      }
      // (Dropped instead: the next one has its place.)
      if (pending[i] === p) i++;
    }
  }

  /**
   * Restored mutations right before they go out: one that the storage does not have any more was settled by another client
   * over the same storage, maybe long ago, and the shard may not know its `mid` any more. It is that one's.
   */
  private async lookUp(conn: Conn): Promise<void> {
    const { gen } = conn;
    const ours = this.pending.filter((p) => p.restored && p.held && p.record.shard === conn.shard);
    conn.looking = true;
    let stored: ReadonlySet<string> | undefined;
    try {
      stored = new Set(await this.storage.has!(ours.map((p) => p.record.mid)));
    } catch {
      /* they go as they are here */
    }
    if (gen !== conn.gen || this.closed) return;
    for (const p of ours) if (stored && !stored.has(p.record.mid)) this.drop(p, null);
    const sure = (conn.looking = new Set(ours));
    this.sendHeld(conn);
    if (conn.looking === sure) conn.looking = undefined;
  }

  /** The shard answered a frame that went after `next`, and did not refuse it: the socket runs as that. */
  private taken(conn: Conn): void {
    const { token } = conn.next!;
    conn.next = undefined;
    conn.as = token;
    conn.unsure = false;
    conn.bad = undefined;
    this.accepted(token);
    this.sendHeld(conn);
  }

  /** What a frame with a qid says of the `auth` frames before it. True: it answers a marker. */
  private answered(conn: Conn, id: string, snap: boolean): boolean {
    const { fence, next, proof, past } = conn;
    if (id === proof?.[0]) {
      conn.proof = undefined;
      this.accepted(proof[1]);
    }
    if (id === past) {
      // What waits to go again stays ahead.
      conn.past = undefined;
      for (const p of conn.first ?? []) if (p.out) conn.first!.delete(p);
      this.sendHeld(conn);
    }
    if (this.claimsAnswered(conn, id) || id === proof?.[0] || id === past) return true;
    if (id === fence) conn.fence = undefined;
    else if (next) {
      const sub = conn.qids.get(id);
      // A `snap` that answers no `sub`: the shard runs the socket as someone else since (it was nobody's). One with a
      // visitor's tag is of before: a query that had failed in the shard, and runs again.
      if (id === next.mark || (sub && (sub.sentAuthSeq! >= next.seq || (snap && !sub.awaitingReply && conn.as === null && fence === undefined)))) this.taken(conn);
    }
    return id === fence || id === next?.mark;
  }

  /** Asks the shard whether it has taken the last `auth` with other claims, if nothing does yet. */
  private markClaims(conn: Conn): void {
    const last = conn.claims?.asks.at(-1);
    if (last) last.mark ??= this.marker(conn);
  }

  /** The marker of the first of `Conn.claims`: the shard has taken those by now, or refused them. */
  private claimsAnswered(conn: Conn, id: string): boolean {
    if (conn.claims?.asks[0]?.mark !== id) return false;
    this.settleClaims(conn, conn.claims);
    return true;
  }

  private settleClaims(conn: Conn, claims: NonNullable<Conn["claims"]>): void {
    const ask = claims.asks.shift()!;
    // One at least of the last ones was taken; or there is no telling; or each was refused.
    const taken = ask.refused < ask.sent;
    const unclear = !taken && ask.earlier;
    if (taken || unclear) claims.runs = taken ? ask.key : undefined;
    if (claims.asks.length) return;
    // A source that was replaced since: its channels wait for the next one's token, whatever became of this.
    const { shard } = conn;
    const now = this.chans.has(shard) && !this.foreign(conn);
    if (unclear) {
      // Which of them was refused, nobody knows: a channel that has to has the last one sent again.
      if (now) this.sendAuth(conn, conn.lastToken!);
      else claims.asks.push({ ...ask, mark: undefined });
    } else if (claims.runs === accessKey(conn.lastToken!)) {
      conn.claims = undefined;
      if (now) this.chans.onAuth(shard, true);
    } else {
      claims.error = ask.error;
      if (now) this.chans.keepOut(shard, ask.error!);
    }
  }

  /** The shard refused the token of an `auth`. */
  private authRefusal(conn: Conn, m: Extract<ServerMessage, { t: "err" }>, err: EmberError): void {
    // One replaced since: nobody waits for it.
    if (conn.fence !== undefined || conn.lastToken === null) return;
    // (In order: the answers to the ones before it are here.)
    const { claims } = conn;
    const ask = claims?.asks[0];
    if (ask) {
      ask.refused++;
      ask.error = err;
      if (!ask.mark && !ask.earlier && ask.refused === ask.sent) this.settleClaims(conn, claims!);
    }
    const asked = conn.next;
    conn.next = conn.proof = undefined;
    if (asked) conn.unsure = false;
    // #217 b4 (§5.1): refused as revoked (a token issued before a revocation): again with a fresh token, with backoff.
    if ((m.revoked === true || this.options.retryRefusedAuth) && this.retryRevoked(conn)) {
      // Nobody's values are not shown in the meantime.
      if (asked && conn.as === null) for (const sub of this.takeSubs(conn)) (conn.authRefused ??= new Set()).add(sub);
      return;
    }
    // The same user goes on with the older token. Who an opaque one was for is not known: signed out, and what the one
    // before it got leaves the screen.
    const unknown = asked && conn.as !== null;
    if (unknown) this.dropValues((s) => conn.qids.get(s.qid) === s);
    this.refusedOn(conn);
    if (unknown) {
      this.sendAuth(conn, null);
      conn.lastToken = asked.token;
      conn.tokenRefused = true;
    }
    this.report(err, { shard: conn.shard });
    // The source gave another one meanwhile.
    if (conn.ready && this.token !== conn.lastToken) this.giveTo(conn, false);
  }

  /**
   * The server refused a frame because the token expired: fetch a fresh one and send `auth` (once per burst of
   * refusals). Frames sent after that `auth` run under the new identity, as the server handles frames in order.
   */
  private reauth(conn: Conn, fresh = false, quiet = false): Promise<ReauthOutcome> {
    // A fresh one (a refusal as revoked) does not wait for a plain one in flight, which may bring a pre-revocation token.
    if (conn.reauth && (!fresh || conn.reauthFresh)) return conn.reauth;
    const gen = conn.gen;
    const seq = conn.authSeq;
    const { authGen } = this;
    const ask = async (): Promise<ReauthOutcome> => {
      try {
        await this.fetchToken(fresh, conn.lastToken, quiet);
      } catch (e) {
        if (authGen !== this.authGen) return "sent";
        // (Another question brought one since: this socket has not got it yet.)
        if (!this.token || this.token === conn.lastToken || !this.holds()) {
          this.report(new EmberError("auth_failed", `auth refresh failed: ${(e as Error).message}`), { shard: conn.shard });
          if (gen !== conn.gen) return "gone";
          if (!quiet) this.refusedOn(conn);
          return "failed";
        }
      }
      if (gen !== conn.gen || !conn.ready) return "gone";
      // The answer of a source replaced since is nobody's here (and says nothing of the token in use).
      if (authGen !== this.authGen) return "sent";
      const { token } = this;
      // Another `auth` carried this very token meanwhile (a fetch that overtook this one): frames sent again run under it.
      if (token && token === conn.lastToken && conn.authSeq !== seq) return "sent";
      // No token, or the very one the shard just refused as expired: sending it again would only bounce.
      if (!token || token === conn.lastToken) {
        if (!quiet) {
          this.refusedOn(conn);
          this.report(new EmberError("auth_expired", "auth expired and no new token is available"), { shard: conn.shard });
        }
        return "failed";
      }
      this.sendAuth(conn, token);
      return "sent";
    };
    // Replaced: over at once. What waited goes with the new source's token.
    let end!: () => void;
    const replaced = new Promise<ReauthOutcome>((resolve) => this.sourceReplaced.add((end = () => resolve("sent"))));
    const p: Promise<ReauthOutcome> = Promise.race([ask(), replaced]).finally(() => {
      this.sourceReplaced.delete(end);
      if (conn.reauth === p) conn.reauth = null;
      this.authMoved();
    });
    conn.reauth = p;
    conn.reauthFresh = fresh;
    this.authMoved();
    return p;
  }

  /** `refuse` for the token this socket sent last: the next one goes to it, whoever fetches it. */
  private refusedOn(conn: Conn): void {
    const { lastToken: token, bad } = conn;
    conn.tokenRefused = !!token;
    if (token) {
      const times = bad?.token === token ? bad.times + 1 : 0;
      conn.bad = { token, times, until: times && Date.now() + Math.min(REFRESH_BACKOFF_MAX_MS, 1_000 * 2 ** (times - 1)) };
    }
    this.refuse(conn.lastToken);
  }

  /**
   * A ready socket refused as revoked (`authExpired`, a refused `auth`): one fresh `auth` at a time, at once or after the
   * backoff (`revokedDelay`). False once the backoff gave up.
   */
  private retryRevoked(conn: Conn): boolean {
    const cur = conn.revokedRetry;
    // Its `auth` not sent yet: this refusal is one of the frames it answers.
    if (cur && conn.authSeq === cur.seq) return true;
    // An `auth` went out since (its own, or another): refused, so the next step; what waited is sent again under it
    // and, refused, waits for that step.
    if (cur) cur.done("sent");
    else if (conn.reauth && conn.reauthFresh) return true;
    const first = this.revokedDelay(conn);
    if (first === null) return false;
    const gen = conn.gen;
    const seq = conn.authSeq;
    let resolve!: (r: ReauthOutcome) => void;
    const wait = new Promise<ReauthOutcome>((r) => (resolve = r));
    const retry = {
      seq,
      wait,
      done: (r: ReauthOutcome) => {
        if (conn.revokedRetry === retry) conn.revokedRetry = null;
        if (conn.reauth === wait) conn.reauth = null;
        resolve(r);
        this.authMoved();
      },
    };
    const hold = () => {
      conn.reauth = wait;
      conn.reauthFresh = true;
    };
    const step = () => {
      conn.revokedTimer = null;
      if (conn.revokedRetry !== retry) return;
      if (gen !== conn.gen || this.closed) return retry.done("gone");
      // Another `auth` went out meanwhile (`setAuth`, a refresh): frames sent again now run under it, and a refusal of
      // it starts the next step.
      if (conn.authSeq !== seq) return retry.done("sent");
      conn.reauth = null;
      const sent = this.reauth(conn, true, true);
      hold();
      void sent.then((r) => {
        if (conn.revokedRetry !== retry) return;
        if (r !== "failed" || gen !== conn.gen || this.closed) return retry.done(r);
        // The fetcher had nothing newer (the token just refused, or none): no refusal will come back to advance the
        // backoff, so its next step is taken here (a caching fetcher that ignores `fresh` is retried too).
        const next = this.revokedDelay(conn);
        if (next === null) {
          this.refusedOn(conn);
          this.report(new EmberError("auth_expired", "auth expired and no new token is available"), { shard: conn.shard });
          retry.done("failed");
          // Signed out on this socket from now on: what waited for the identity is nobody's.
          if (conn.as === null) this.sendRefused(conn);
          return;
        }
        conn.revokedTimer = setTimeout(step, next);
      });
    };
    conn.revokedRetry = retry;
    hold();
    if (first === 0) step();
    else conn.revokedTimer = setTimeout(step, first);
    return true;
  }

  /** A `hello` refused as revoked: the socket starts over with a fresh token after the backoff. False once it gave up. */
  private restartRevoked(conn: Conn): boolean {
    const delay = this.revokedDelay(conn);
    if (delay === null) return false;
    this.dropSocket(conn);
    conn.freshNext = true;
    this.authMoved();
    conn.state = "waiting";
    this.clearTimer(conn, "retryTimer");
    conn.retryTimer = setTimeout(() => {
      conn.retryTimer = null;
      if (this.needed(conn) && this.online && !this.closed) void this.connect(conn);
      else {
        conn.state = this.online ? "idle" : "offline";
        this.emitState();
      }
    }, delay);
    this.emitState();
    return true;
  }

  /**
   * #217 b4 (docs/design/auth-refresh.md §5.1): the delay before a socket refused as revoked retries with a fresh token,
   * or null to stop: at once, then 1, 2, 4, 8, 16, 32 s while the refusals keep coming for the same identity (`authGen`).
   */
  private revokedDelay(conn: Conn): number | null {
    const now = Date.now();
    const last = conn.revoked;
    const tries = last && last.gen === this.authGen && now - last.at <= REVOKED_RESET_MS ? last.tries : 0;
    conn.revoked = { tries: tries + 1, at: now, gen: this.authGen, token: conn.lastToken };
    if (tries > REVOKED_RETRIES) {
      // One that a renewal brought late in the source's wait: the question after it is a fresh one again.
      if (this.limited && this.token === conn.lastToken) this.limited.fresh = true;
      return null;
    }
    return tries === 0 ? 0 : 1000 * 2 ** (tries - 1);
  }

  // ---------------------------------------------------------------------------------------------- queries

  private toArgs(args: unknown): Record<string, unknown> {
    if (args === undefined) return {};
    if (!args || typeof args !== "object" || Array.isArray(args)) throw new EmberError("bad_args", "args must be an object");
    return args as Record<string, unknown>;
  }

  /**
   * Rejects args that cannot be sent (`wireArgs`), before anything is stored or sent, and invalid ones when the client
   * knows the function's shape (`validate` option). With a plugin that has `hook`, which may make values of them, the
   * former is asked of what it gave.
   */
  private checkArgs(fn: string, args: Record<string, unknown>, hook?: "queryArgs" | "mutationArgs" | "actionArgs"): void {
    if (!hook || !this.px?.[hook]) this.wireArgs(fn, args);
    const shape = this.options.validate?.[fn] as ObjectShape | undefined;
    if (!shape) return;
    const r = validate(shape, args);
    if (!r.ok) throw new EmberError("ValidationError", `Invalid arguments for ${fn}: ${r.path}: ${r.message}`, { path: r.path, issues: [{ path: r.path, message: r.message }] }, { outcome: "rejected" });
  }

  /** `args` as they are sent. Throws for a `Date`, a `Map`, a `Set`, an `ArrayBuffer`, a function: JSON would lose them. */
  private wireArgs(fn: string, args: Record<string, unknown>): Record<string, unknown> {
    const why = unencodable(args, "args");
    if (why) throw new EmberError("bad_args", `Invalid arguments for ${fn}: ${why}`, undefined, { outcome: "rejected" });
    return args;
  }

  /**
   * The shard of a call: `opts.shard`, else the function's routing argument or token claim (generated api), else
   * `defaultShard`. Throws when there is none (a `fromAuth` function whose token is not known yet included).
   */
  private shardOf(opts: ShardOptions | undefined, ref?: AnyFunctionReference, args?: unknown): string {
    const claimed = this.claimSpec(ref, opts);
    if (claimed) {
      const s = this.claimShard(getFunctionName(ref!), claimed, true);
      if (typeof s !== "string") throw s;
      return s;
    }
    const shard = ref ? routeShard(ref, args, opts?.shard, this.options.defaultShard) : (opts?.shard ?? this.options.defaultShard);
    if (!shard) {
      const spec = ref && getFunctionShard(ref);
      if (spec) throw new EmberError("no_shard", `${getFunctionName(ref!)} runs in "${spec.kind}" shards: pass { shard: "${spec.kind}:<key>" }`);
      throw new EmberError("no_shard", "no shard given and no defaultShard configured");
    }
    return shard;
  }

  private nextQid(): string {
    return `${this.sessionId}.${(++this.qidCounter).toString(36)}`;
  }

  private subKey(shard: string, fn: string, argsJson: string): string {
    return `${shard}\u0000${fn}\u0000${argsJson}`;
  }

  /**
   * `ClientPluginHost.refresh` (the client is its plugin's host): `result` runs again for every value shown. A lock:
   * the decoded server values (`hydrate` without a WebSocket) go too, and a decode in flight finds its entry gone (it
   * never puts plaintext back).
   */
  private refresh(lock?: boolean): void {
    if (lock) {
      this.hydrated.clear();
      for (const p of this.pending) p.opt &&= p.update = undefined;
    }
    const all = [...this.subs.values()];
    for (const s of all) s.dec = undefined;
    this.recompute(all);
  }

  /** Plugins' `queryArgs` (the args as they are without plugins); the app's args are kept for `getAllQueries`. */
  private qArgs(a: Record<string, unknown>, fn: string, shard: string): Record<string, unknown> {
    if (!this.px?.queryArgs) return a;
    const w = this.wireArgs(fn, this.px.queryArgs(a, { kind: "query", fn, shard }));
    if (w !== a) (this.app ??= new WeakMap()).set(w, a);
    return w;
  }

  /** Plugins' `result` of a one-shot answer (a promise when it is async or fails), or `value` without plugins. */
  private out(kind: ClientPluginCall["kind"], fn: string, shard: string, value: unknown): unknown {
    const px = this.px;
    // A throw becomes the rejection.
    return px?.result ? Promise.resolve().then(() => px.result!(value, { kind, fn, shard })) : value;
  }

  /**
   * The base value of `s` as the app sees it: `baseOf(s)` without plugins; with them, what `result` made of it (run
   * once per base value; while a promise is pending, the previous one, or null), its error in `s.dec.err`.
   */
  private view(s: Sub): { value: unknown } | null {
    const b = baseOf(s);
    // The client's own value: what a plugin makes of it is the plugin's.
    if (b) readOnly(b.value);
    const px = this.px;
    if (!px?.result || !b) return b;
    const d = s.dec;
    if (d && d.src === b.value) return d.v;
    const dd: NonNullable<Sub["dec"]> = (s.dec = { src: b.value, v: d?.err ? null : (d?.v ?? null) });
    const fail = (e: unknown) => ((dd.v = null), (dd.err = plugErr(e)));
    try {
      const r = px.result(b.value, { kind: "query", fn: s.fn, shard: s.shard });
      // Settled later: shown then, while it is still the outcome of this base value (`s.dec` is still `dd`: a stale one
      // is no entry's any more, and its recompute shows the same). Here, not in plugin-run.ts: no chunk to load, so
      // nothing can leave it loading, nor ever show the undecoded value.
      if (isThen(r)) Promise.resolve(r).then((value) => (dd.v = { value }), fail).then(() => this.recompute([s]));
      else dd.v = { value: r };
    } catch (e) {
      fail(e);
    }
    return dd.v;
  }

  /**
   * False where the client cannot open a socket (`WebSocket: null`, or none available: a server rendering the app). Hooks then
   * read a query once over HTTP (`fetchForHydration` + `hydrate`) instead of subscribing to it.
   */
  get realtime(): boolean {
    return !!this.WS;
  }

  /**
   * @internal Bumped by every `setAuth`/`clearAuth`: a read started under one generation (a server render's
   * `fetchForHydration`) is not handed to `hydrate` under another.
   */
  get authEpoch(): number {
    return this.authGen;
  }

  /**
   * @internal Who a call of `ref` reads as now: the auth generation, the token's identity and, for a `fromAuth`
   * function called without `{ shard }`, the shard of its claim. Hooks key what they keep across renders (a pending
   * suspension) by it as well, so two users (or two orgs of one) never share one.
   */
  identityScope(ref: AnyFunctionReference, opts?: ShardOptions): string {
    let who: string;
    const token = this.tokenInUse();
    if (!this.authFetcher) who = "anon";
    else if (!this.tokenKnown && !token) who = "?";
    else if (!token) who = "anon";
    else {
      const id = jwtIdentity(token);
      who = id ? identityCacheKey(id) : `opaque:${token}`;
    }
    return `${this.authGen}\u0000${who}\u0000${this.currentClaimShard(ref, opts) ?? ""}`;
  }

  /**
   * Low-level handle for `useSyncExternalStore`: `getSnapshot` is stable between changes, `subscribe` ref-counts a
   * deduplicated server subscription for `(shard, fn, args)`.
   */
  watchQuery<Q extends QueryReference>(
    ref: Q,
    args: Q["_args"],
    opts?: ShardOptions,
  ): { subscribe(listener: () => void): () => void; getSnapshot(): QuerySnapshot<Q["_returnType"]> } {
    const route = this.claimRoute(ref, opts);
    if (route) {
      // `fromAuth`: the shard of the token's claim, followed as the token changes (an org switch moves it).
      const store = new RoutedStore<QuerySnapshot<Q["_returnType"]>, ReturnType<EmberClient["watchQuery"]>>(
        route,
        (shard) => this.watchQuery(ref, args, { ...opts, shard }),
        LOADING as QuerySnapshot<Q["_returnType"]>,
        (error) => snapOf("error", undefined, error) as QuerySnapshot<Q["_returnType"]>,
      );
      return { subscribe: store.subscribe, getSnapshot: store.getSnapshot };
    }
    let a = this.toArgs(args);
    const shard = this.shardOf(opts, ref, a);
    const fn = getFunctionName(ref);
    try {
      this.checkArgs(fn, a, "queryArgs");
      a = this.qArgs(a, fn, shard);
    } catch (e) {
      const snap = snapOf("error", undefined, plugErr(e)) as QuerySnapshot<Q["_returnType"]>;
      return { subscribe: () => () => {}, getSnapshot: () => snap };
    }
    const argsJson = stableStringify(a);
    const key = this.subKey(shard, fn, argsJson);
    return {
      subscribe: (listener) => this.addListener(key, shard, fn, a, argsJson, listener),
      getSnapshot: () => (this.subs.get(key)?.snapshot ?? this.hydrated.get(key)?.snapshot ?? LOADING) as QuerySnapshot<Q["_returnType"]>,
    };
  }

  /**
   * Subscribe to a query. `cb` runs on every change (and right away if a deduplicated subscription already has a
   * value). Returns the unsubscribe function.
   */
  subscribe<Q extends QueryReference>(
    ref: Q,
    args: Q["_args"],
    opts: ShardOptions | undefined,
    cb: (snapshot: QuerySnapshot<Q["_returnType"]>) => void,
  ): () => void {
    const w = this.watchQuery(ref, args, opts);
    let last: QuerySnapshot | null = null;
    const listener = () => {
      const s = w.getSnapshot();
      if (s === last) return;
      last = s;
      cb(s);
    };
    const off = w.subscribe(listener);
    if (w.getSnapshot().status !== "loading") listener();
    return off;
  }

  /** The current snapshot of a subscribed query (LOADING when not subscribed). */
  localQueryResult<Q extends QueryReference>(ref: Q, ...rest: ArgsAndOptions<Q, ShardOptions>): QuerySnapshot<Q["_returnType"]> {
    const [args, opts] = rest as unknown as [Q["_args"] | undefined, ShardOptions | undefined];
    return this.watchQuery(ref, args ?? {}, opts).getSnapshot();
  }

  /**
   * @internal The page subscriptions of `(ref, args)` for `watchPaginatedQuery` (paginate.ts, imported only by apps
   * that paginate): keys, ref-counted listeners that may start from another page's confirmed value, snapshots.
   */
  pageHost(ref: QueryReference, args: Record<string, unknown>, opts: ShardOptions & { initialNumItems: number }): PageHost | EmberError {
    const a = this.toArgs(args);
    const fn = getFunctionName(ref);
    const shard = this.shardOf(opts, ref, a);
    // Plugins' `queryArgs` too (after the client checks the args the app passed).
    const withOpts = (paginationOpts: Record<string, unknown>) => this.qArgs({ ...a, paginationOpts }, fn, shard);
    try {
      const first = { numItems: opts.initialNumItems, cursor: null };
      this.checkArgs(fn, { ...a, paginationOpts: first }, "queryArgs");
      withOpts(first);
    } catch (e) {
      return plugErr(e);
    }
    return {
      key: (paginationOpts) => this.subKey(shard, fn, stableStringify(withOpts(paginationOpts))),
      listen: (paginationOpts, listener, seedFrom, fresh) => {
        const args = withOpts(paginationOpts);
        const argsJson = stableStringify(args);
        return this.addListener(this.subKey(shard, fn, argsJson), shard, fn, args, argsJson, listener, seedFrom === undefined ? undefined : this.seedOf(seedFrom), fresh);
      },
      snapshot: (key) => this.subs.get(key)?.snapshot ?? LOADING,
      confirmed: (key) => {
        const s = this.subs.get(key);
        return s?.confirmed && !s.error ? s.confirmed.value : undefined;
      },
      answered: (key) => {
        const s = this.subs.get(key);
        return !!s?.confirmed && !s.error && s.awaitingReply === false;
      },
      onSame: (key, listener) => {
        const s = this.subs.get(key);
        if (s) (s.same ??= new Set()).add(listener);
      },
    };
  }

  /** The confirmed value of a subscription with what `resume` needs, for another subscription to start from. */
  private seedOf(key: string): Seed | undefined {
    const s = this.subs.get(key);
    if (!s?.confirmed || s.error || s.authGen !== this.authGen) return undefined;
    return { value: s.confirmed.value, version: s.version, epoch: s.epoch, ik: s.ik, authGen: s.authGen, fromHttp: s.fromHttp === true, owner: s.owner };
  }

  private addListener(key: string, shard: string, fn: string, args: Record<string, unknown>, argsJson: string, listener: () => void, seed?: Seed, fresh = false): () => void {
    if (this.closed) return () => {};
    let sub = this.subs.get(key);
    if (sub && !sub.listeners.size && (fresh || !this.reusable(sub))) {
      // Kept for another identity (defense in depth: identity changes end these already), or not wanted (`fresh`):
      // never handed out.
      this.endLingering(sub);
      sub = undefined;
    }
    if (!sub) {
      sub = {
        key, shard, fn, args, argsJson,
        qid: this.nextQid(),
        listeners: new Set(),
        confirmed: null,
        local: null,
        version: 0,
        epoch: null,
        authGen: -1,
        error: null,
        snapshot: LOADING,
        ...(this.rumWanted ? { rumAt: this.rumMark()! } : {}),
      };
      const hydrated = seed || fresh ? undefined : this.hydrated.get(key);
      if (hydrated) {
        // A value the server rendered (SSR): shown now, and the `sub` asks to resume from it (as after `httpFirst`).
        // Its snapshot is the one `getSnapshot` returned so far: the same object, so React sees no change.
        this.hydrated.delete(key);
        const h = hydrated.query;
        seed = { value: h.value, version: h.version, epoch: h.epoch || null, ik: h.ik || undefined, authGen: this.authGen, fromHttp: true, owner: undefined };
        sub.snapshot = hydrated.snapshot;
      }
      if (seed && seed.authGen === this.authGen) {
        // The server's value for these args too (a pinned page): shown now, and the `sub` asks to resume from it.
        // (`Seed`'s fields but `value`: version, epoch, ik, authGen, fromHttp, owner.)
        const { value, ...rest } = seed;
        Object.assign(sub, rest, { confirmed: { value } });
      }
      // The app keeps this caller from the shard, for all that is known: while the refused socket waits for its next try. (Not once
      // nothing waits: whoever asks then is the next try.)
      const shut = this.conns.get(shard);
      if (shut?.state === "waiting" && shut.shut?.gen === this.authGen) sub.error = shut.shut.error;
      this.subs.set(key, sub);
      index(this.subsByShard, shard, sub);
      index(this.subsByFn, fn, sub);
      this.recompute([sub]);
      const conn = this.ensure(shard);
      // A cached value may let the `sub` resume (nothing downloaded): it waits for the cache, briefly.
      if (!sub.confirmed && !sub.error && !fresh && (this.offline || this.snapshots)) this.startLocal(sub);
      if (!conn.ready && !sub.confirmed && !sub.local && !sub.localPending && !sub.httpFirst) this.maybeHttpFirst(conn, sub);
      if (this.subscribable(conn) && !sub.httpFirst && !sub.localPending && !conn.qids.has(sub.qid)) this.sendSub(conn, sub);
      if (sub.confirmed) this.persist([sub]);
    }
    else if (fresh && (sub.confirmed || sub.local)) {
      // Another list shows it too: it asks again for both, for the full value.
      this.dropLocal(sub);
      Object.assign(sub, { confirmed: null, epoch: null, ik: undefined, resumeBase: undefined, resumeOffered: undefined });
      const conn = this.ensure(shard);
      if (conn.qids.delete(sub.qid)) {
        this.send(conn, { t: "unsub", qid: sub.qid });
        // What is on its way to the old one is no answer to this.
        sub.qid = this.nextQid();
        this.sendSub(conn, sub);
      }
      this.recompute([sub]);
    }
    else if (sub.graceTimer) {
      // Back within `unsubscribeGraceMs`: the live subscription (and its value) is reused.
      clearTimeout(sub.graceTimer);
      sub.graceTimer = undefined;
      this.lingering.delete(sub);
    }
    const s = sub;
    // A fresh wrapper per call so the same function can be added twice and removed once.
    const entry = () => listener();
    s.listeners.add(entry);
    let done = false;
    return () => {
      if (done) return;
      done = true;
      s.listeners.delete(entry);
      if (s.listeners.size) return;
      // Whose value it holds now: a grace period started after the identity changed would keep it for the next one.
      const gen = this.identityGen;
      s.leftGen = gen;
      // Deferred so an unsubscribe + resubscribe in the same tick (React StrictMode, re-render) keeps the sub.
      queueMicrotask(() => {
        if (s.listeners.size || this.subs.get(s.key) !== s || s.graceTimer) return;
        const grace = this.options.unsubscribeGraceMs ?? 0;
        if (grace > 0 && !this.closed && gen === this.identityGen && this.reusable(s)) {
          s.graceTimer = setTimeout(() => {
            s.graceTimer = undefined;
            this.lingering.delete(s);
            this.dropSub(s);
          }, grace);
          this.lingering.add(s);
          if (this.lingering.size > UNSUBSCRIBE_GRACE_MAX) this.endLingering(this.lingering.values().next().value!);
          return;
        }
        this.dropSub(s);
      });
    };
  }

  /**
   * A subscription without listeners (waiting out its grace, or left this turn) may be reused only under the identity
   * its value was computed for: confirmed (`authGen`, owner), local or cached (`localGen`), or listened to (`leftGen`).
   */
  private reusable(s: Sub): boolean {
    if (s.leftGen !== undefined && s.leftGen !== this.identityGen) return false;
    if (s.local && s.localGen !== this.identityGen) return false;
    if (!s.confirmed && !s.error) return true;
    if (s.authGen !== this.authGen) return false;
    if (!s.owner || !this.tokenKnown) return true;
    return s.owner.key === (tokenOwner(this.token)?.key ?? s.owner.key);
  }

  private endLingering(s: Sub): void {
    clearTimeout(s.graceTimer);
    s.graceTimer = undefined;
    this.lingering.delete(s);
    this.dropSub(s);
  }

  /**
   * Whoever the client runs as may have changed: values produced before are someone else's. With `end`, every
   * subscription without listeners ends now (`unsub` sent, timers cleared): those waiting out `unsubscribeGraceMs`
   * and those whose last listener left this turn (their deferred cleanup has not run yet).
   */
  private identityChanged(end: boolean): void {
    this.identityGen++;
    if (!end) return;
    for (const s of [...this.lingering]) this.endLingering(s);
    for (const s of [...this.subs.values()]) if (!s.listeners.size) this.endLingering(s);
  }

  /** The last listener of `s` left (and its grace, if any, ran out): the subscription ends. */
  private dropSub(s: Sub): void {
    if (s.listeners.size || this.subs.get(s.key) !== s) return;
    this.subs.delete(s.key);
    unindex(this.subsByShard, s.shard, s);
    unindex(this.subsByFn, s.fn, s);
    // An optimistic update that read this query (`getQuery`, `updateQuery`) or listed its function's (`getAllQueries`)
    // runs again next time: what it read is gone now.
    if (this.overlayCache && (this.overlayCache.fns.has(s.fn) || this.overlayCache.keys.has(s.key))) this.overlayCache = null;
    this.optimisticSubs.delete(s);
    this.deferredSubs.delete(s);
    if (s.localTimer) clearTimeout(s.localTimer);
    s.localTimer = undefined;
    s.localPending = false;
    this.dropLocal(s);
    const conn = this.conns.get(s.shard);
    this.cancelHttpFirst(conn, s);
    if (conn && conn.qids.get(s.qid) === s) {
      conn.qids.delete(s.qid);
      if (this.subscribable(conn)) this.send(conn, { t: "unsub", qid: s.qid });
    }
    this.release(s.shard);
  }

  /**
   * `httpFirst`: the first value of `sub` over HTTP while its socket opens. The answer is used only if it still is
   * the first one (no snapshot yet) and the identity did not change meanwhile; it carries the shard's version, epoch
   * and identity tag, so the `sub` that follows asks to `resume` from it.
   */
  private maybeHttpFirst(conn: Conn, sub: Sub): void {
    if (!(this.options.httpFirst ?? !crossOrigin(this.httpBase)) || !this.fetchImpl || this.closed || !this.online) return;
    if (this.authFetcher && !this.tokenKnown) {
      // Decided once the token is known: worth it only if the socket has not opened meanwhile (a token read from
      // local storage); a token fetched over the network took as long as the upgrade. Signed out (known, null) it
      // goes now, anonymously: no fetcher call per subscription.
      const gen = conn.gen;
      void this.fetchToken().then(
        () => {
          if (conn.gen === gen && conn.ws?.readyState !== OPEN && !conn.ready && this.subs.get(sub.key) === sub && !sub.confirmed && !sub.local && !sub.httpFirst && this.tokenKnown) this.startHttpFirst(conn, sub);
        },
        () => undefined,
      );
      return;
    }
    this.startHttpFirst(conn, sub);
  }

  private startHttpFirst(conn: Conn, sub: Sub): void {
    if ((conn.httpFirsts ?? 0) >= (this.options.httpFirstLimit ?? 8)) return;
    conn.httpFirsts = (conn.httpFirsts ?? 0) + 1;
    sub.httpFirst = true;
    const abort = typeof AbortController === "function" ? new AbortController() : undefined;
    sub.httpAbort = abort;
    (conn.httpFirstWaiting ??= new Set()).add(sub);
    const gen = this.authGen;
    // Fetched with the token of this identity: an answer that comes after it changed is someone else's.
    const idGen = this.identityGen;
    const done = () => {
      // Out of the waiting set whatever happened, so a cancel that could not reach this `conn` never blocks the flush.
      const waited = conn.httpFirstWaiting?.delete(sub) ?? false;
      // Cancelled (`ready` came first, unsubscribed, closed): whoever cancelled it took care of the `sub`.
      if (!sub.httpFirst || sub.httpAbort !== abort) {
        if (waited) this.flushHttpFirst(conn);
        return;
      }
      sub.httpFirst = false;
      sub.httpAbort = undefined;
      (conn.httpFirstDone ??= []).push(sub);
      this.flushHttpFirst(conn);
    };
    void this.httpFirstQuery(conn, sub, abort?.signal, gen, idGen).then(
      (r) => {
        if (abort?.signal.aborted) return;
        if (this.subs.get(sub.key) === sub && !sub.confirmed && (!sub.error || sub.error === conn.shut?.error) && gen === this.authGen && idGen === this.identityGen && r && accessKey(r.sentAs) === accessKey(this.token)) {
          // (Neither generation moves when a source goes from a token that does not say who it is to another one, or to none:
          // hence the token. The rest: `HttpFirstValue`'s fields but `value`.)
          const { value, sentAs: _, ...rest } = r;
          Object.assign(sub, rest, { confirmed: { value }, authGen: gen, fromHttp: true, error: null });
          this.rumFirst(undefined, sub);
          sub.owner = tokenOwner(this.token);
          this.dropLocal(sub);
          this.persist([sub]);
          this.recompute([sub]);
        }
        done();
      },
      () => done(),
    );
  }

  /**
   * The pipelined `sub`s that waited for their HTTP answers (with one, the socket only confirms the value): together,
   * once none of this shard's is still in flight, so they share the turn's frame (feature "batch") instead of one
   * frame each as the answers trickle in. They resume from the version they got, so waiting for the others loses no
   * change; `ready` cancels the fetches still running and subscribes everything at once.
   */
  private flushHttpFirst(conn: Conn): void {
    if (conn.httpFirstWaiting?.size || !conn.httpFirstDone?.length) return;
    const subs = conn.httpFirstDone;
    conn.httpFirstDone = undefined;
    if (!this.subscribable(conn)) return; // the hello (or `ready`) subscribes them
    for (const sub of subs) if (this.subs.get(sub.key) === sub && !sub.httpFirst && !sub.localPending && !conn.qids.has(sub.qid)) this.sendSub(conn, sub);
  }

  /** Stops `sub`'s HTTP first fetch (its answer would be a second download of what the socket sends). */
  private cancelHttpFirst(conn: Conn | undefined, sub: Sub): void {
    if (!sub.httpFirst) return;
    sub.httpFirst = false;
    const abort = sub.httpAbort;
    sub.httpAbort = undefined;
    abort?.abort();
    if (!conn) return;
    conn.httpFirstWaiting?.delete(sub);
    this.flushHttpFirst(conn);
  }

  /**
   * A query over HTTP with the shard's version, epoch and identity tag (null when the server sends none). Only for a
   * subscription with nothing on screen yet (`httpFirst`): one with a cached value resumes over the socket instead.
   */
  private async httpQuery(fn: string, args: Record<string, unknown>, shard: string, signal?: AbortSignal): Promise<HttpFirstAnswer | null> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const { token: sentAs } = this;
    if (sentAs) headers.authorization = `Bearer ${sentAs}`;
    // `warm`: the `sub` follows, and the shard keeps this run for it (a runtime before it ignores the field).
    const init: RequestInit = { method: "POST", headers, body: stringify({ fn, args, shard, warm: true }), redirect: "manual" };
    if (signal) init.signal = signal;
    const url = `${this.httpBase}/api/query`;
    const res = await this.fetchImpl!(url, init);
    if (redirected(res, url, !this.options.fetch)) return null;
    const v = httpFirstValue(parse(await res.text()));
    return v && { ...v, sentAs };
  }

  /**
   * `sub`'s HTTP first value, fetched with the others of this turn for the same shard (`flushHttpBatch`). Settles
   * as a lone `httpQuery` would: rejects once `signal` aborts (the batch goes on for the others), null for an error.
   */
  private httpFirstQuery(conn: Conn, sub: Sub, signal: AbortSignal | undefined, authGen: number, identityGen: number): Promise<HttpFirstAnswer | null> {
    if (this.queryBatch === false) return this.httpQuery(sub.fn, sub.args, sub.shard, signal);
    return new Promise((resolve, reject) => {
      signal?.addEventListener("abort", () => reject(Object.assign(new Error("aborted"), { name: "AbortError" })), { once: true });
      if (!conn.httpBatch) {
        conn.httpBatch = [];
        queueMicrotask(() => this.flushHttpBatch(conn));
      }
      conn.httpBatch.push({ sub, signal, authGen, identityGen, resolve, reject });
    });
  }

  /**
   * The turn's HTTP first fetches of `conn`'s shard: one `POST /api/query/batch` (one request, one shard call), or
   * `POST /api/query` for a lone one or a runtime without the batch. Only those still asked under the current
   * identity go, with its token (all of one batch share it); the others settle null now (their answer would be
   * dropped anyway). Each answer is still checked by `startHttpFirst` against the generations it was asked under.
   */
  private flushHttpBatch(conn: Conn): void {
    const items = conn.httpBatch ?? [];
    conn.httpBatch = undefined;
    const current = (i: HttpFirstItem) => !i.signal?.aborted && i.authGen === this.authGen && i.identityGen === this.identityGen && !this.closed;
    const live = items.filter(current);
    for (const i of items) if (!live.includes(i)) i.resolve(null);
    const alone = (list: HttpFirstItem[]) => {
      for (const i of list) {
        if (current(i)) this.httpQuery(i.sub.fn, i.sub.args, i.sub.shard, i.signal).then(i.resolve, i.reject);
        else i.resolve(null);
      }
    };
    if (live.length < 2 || this.queryBatch === false) return alone(live);
    for (let k = 0; k < live.length; k += MAX_QUERY_BATCH) {
      const chunk = live.slice(k, k + MAX_QUERY_BATCH);
      // The request outlives any one query: it is cancelled only once every query of it was.
      const ctl = typeof AbortController === "function" ? new AbortController() : undefined;
      let open = chunk.length;
      for (const i of chunk) i.signal?.addEventListener("abort", () => --open === 0 && ctl?.abort(), { once: true });
      this.httpQueryBatch(conn.shard, chunk, ctl?.signal).then(
        (out) => {
          if (out === "unsupported") {
            this.queryBatch = false;
            return alone(chunk);
          }
          chunk.forEach((i, n) => i.resolve(out?.[n] ?? null));
        },
        (e) => {
          for (const i of chunk) i.reject(e);
        },
      );
    }
  }

  /**
   * One `POST /api/query/batch` for `items` (one shard, the current token): an answer per query (null for an error),
   * null for all when the request failed as a whole (an invalid token, a server error), "unsupported" when the runtime
   * does not serve the batch (an older one answers it as a call of a function "batch": the shard in the query string
   * keeps that call on the shard the fetches go to anyway).
   */
  private async httpQueryBatch(shard: string, items: HttpFirstItem[], signal?: AbortSignal): Promise<Array<HttpFirstAnswer | null> | null | "unsupported"> {
    const headers: Record<string, string> = { "content-type": "application/json" };
    const { token: sentAs } = this;
    if (sentAs) headers.authorization = `Bearer ${sentAs}`;
    const queries = items.map((i) => ({ fn: i.sub.fn, args: i.sub.args, warm: true }));
    const init: RequestInit = { method: "POST", headers, body: stringify({ shard, queries }), redirect: "manual" };
    if (signal) init.signal = signal;
    const url = `${this.httpBase}/api/query/batch?shard=${encodeURIComponent(shard)}`;
    const res = await this.fetchImpl!(url, init);
    if (redirected(res, url, !this.options.fetch)) return null;
    let b: { ok?: unknown; results?: unknown } | null;
    try {
      b = parse(await res.text()) as { ok?: unknown; results?: unknown } | null;
    } catch {
      b = null;
    }
    if (b?.ok === true && Array.isArray(b.results) && b.results.length === items.length) return b.results.map(httpFirstValue).map((v) => v && { ...v, sentAs });
    if (res.status === 401 || res.status === 429 || res.status >= 500) return null;
    return "unsupported";
  }

  /** Reads the offline adapter / snapshot cache for a new subscription; its `sub` waits for it (`LOCAL_WAIT_MS` at most). */
  private startLocal(sub: Sub): void {
    sub.localPending = true;
    sub.localTimer = setTimeout(() => this.localReady(sub), LOCAL_WAIT_MS);
    this.reloadLocal(sub);
  }

  private reloadLocal(sub: Sub): void {
    if (this.offline) void this.loadLocal(sub);
    else if (this.snapshots) this.loadCached(sub);
    else this.localReady(sub);
  }

  /**
   * The cache was read (or gave up): the `sub` goes now, resuming from a cached value when there is one; without one,
   * `httpFirst` may still fetch the first value while the socket opens.
   */
  private localReady(sub: Sub): void {
    if (!sub.localPending) return;
    sub.localPending = false;
    if (sub.localTimer) clearTimeout(sub.localTimer);
    sub.localTimer = undefined;
    if (this.subs.get(sub.key) !== sub || this.closed) return;
    const conn = this.conns.get(sub.shard);
    if (!conn) return;
    // A local or cached value is on screen already: the socket's `sub` (with `resume` from a cached one) confirms it,
    // no HTTP round trip on top. Without one, HTTP-first fetches the first value while the socket opens.
    if (!sub.confirmed && !sub.local && !conn.ready && !sub.httpFirst) this.maybeHttpFirst(conn, sub);
    if (this.subscribable(conn) && !conn.qids.has(sub.qid) && !sub.httpFirst) this.sendSub(conn, sub);
  }

  /**
   * The cache key of who the client runs as now, for the snapshot cache: `"anon"` signed out; null when unknown
   * (an opaque token) or the token has expired (a cached value is then not shown).
   */
  private cacheIdentity(): string | null | Promise<string | null> {
    if (!this.authFetcher) return "anon";
    const of = (token: string | null): string | null => {
      if (!token) return "anon";
      const exp = jwtExp(token);
      if (exp !== null && exp * 1000 <= Date.now()) return null;
      return tokenOwner(token)?.key ?? null;
    };
    if (this.token) return of(this.token);
    return this.fetchToken().then(of, () => null);
  }

  /** The snapshot cache's value for `sub` under the current identity (`snapshotCache`). */
  private loadCached(sub: Sub): void {
    const cache = this.snapshots!;
    const gen = this.authGen;
    const idGen = this.identityGen;
    const seq = (sub.localSeq = (sub.localSeq ?? 0) + 1);
    // Read for the identity of this generation: once it changed the entry is someone else's, never shown.
    const live = () => this.subs.get(sub.key) === sub && !sub.confirmed && gen === this.authGen && idGen === this.identityGen;
    const found = (e: CachedSnapshot | undefined) => {
      // A newer read took over (an identity change re-reads): it decides, this one is dropped.
      if (sub.localSeq !== seq) return;
      if (live() && e) {
        sub.local = { value: e.value, source: "cache", version: e.version, epoch: e.epoch, ik: e.ik };
        sub.localGen = idGen;
        this.recompute([sub]);
      }
      this.localReady(sub);
    };
    const read = (id: string | null) => {
      if (sub.localSeq !== seq) return;
      if (!id || !live()) return found(undefined);
      let e: CachedSnapshot | undefined | Promise<CachedSnapshot | undefined>;
      try {
        e = cache.get(id, sub.key);
      } catch {
        return found(undefined);
      }
      if (isThen(e)) (e as Promise<CachedSnapshot | undefined>).then(found, () => found(undefined));
      else found(e as CachedSnapshot | undefined);
    };
    const id = this.cacheIdentity();
    if (isThen(id)) (id as Promise<string | null>).then(read, () => read(null));
    else read(id as string | null);
  }

  /**
   * A query over HTTP with what `hydrate()` needs: for SSR and loaders. Serialize the result with `encodeJson` (values
   * may hold bigint/bytes) and hand it to the browser client's `hydrate()`; its first subscription of the same query
   * shows the value at once and resumes from it (the shard answers `unchanged` unless something changed since).
   */
  async fetchForHydration<Q extends QueryReference>(ref: Q, ...rest: ArgsAndOptions<Q, ShardOptions>): Promise<HydratedQuery<Q["_returnType"]>> {
    const [args, opts] = rest as unknown as [Q["_args"] | undefined, ShardOptions | undefined];
    const fn = getFunctionName(ref);
    let a = this.toArgs(args);
    this.checkArgs(fn, a, "queryArgs");
    const routed = this.shardOrWait(opts, ref, a);
    const shard = typeof routed === "string" ? routed : await routed;
    // As a subscription sends and keys them (plugins' `queryArgs`). The value stays the wire's: `hydrate` hands it
    // to the subscription, whose `result` decodes it (a decoded value never becomes a confirmed one).
    a = this.qArgs(a, fn, shard);
    const { status, body, owner, authGen } = await this.postQuery(fn, a, shard);
    const b = body as { ok?: boolean; value?: unknown; version?: unknown; epoch?: unknown; ik?: unknown; error?: WireErrorLike };
    if (!b || b.ok !== true) throw errorFromWire(b?.error ? { message: `HTTP ${status}`, ...b.error } : { message: `HTTP ${status}` }, `http_${status}`);
    // A runtime without them (older): the client then subscribes without `resume`.
    const version = typeof b.version === "number" ? b.version : 0;
    const epoch = typeof b.epoch === "string" ? b.epoch : "";
    const ik = typeof b.ik === "string" ? b.ik : "";
    const h: HydratedQuery<Q["_returnType"]> = { fn, args: a, shard, value: b.value as Q["_returnType"], version, epoch, ik };
    // Whose read it is: this client's `hydrate()` takes it only while the token is still theirs.
    this.hydrationOwners.set(h, { owner, authGen });
    return h;
  }

  /**
   * Values fetched on the server (`fetchForHydration`): the first subscription of each starts from it (shown at once,
   * `resume` instead of a download). Dropped on sign-in/out; ignored for a query this client already has. With a
   * plugin's `result`, on a server (no WebSocket: nothing subscribes there) the value is decoded here: the promise
   * returned settles once the snapshot shows its outcome (undefined without one).
   */
  hydrate(...entries: HydratedQuery[]): Promise<unknown> | undefined {
    const px = this.px;
    const waits: Promise<void>[] = [];
    for (const h of entries) {
      if (!h || typeof h.fn !== "string" || typeof h.shard !== "string") continue;
      const key = this.subKey(h.shard, h.fn, stableStringify(this.toArgs(h.args)));
      // Read here (`fetchForHydration`) under a source `setAuth` replaced since (its new token may still be on its
      // way), or for someone the token no longer is: never shown to who it is now, loading subscription or not.
      // (A renewed JWT of the same source keeps its `authGen`; an entry from the server takes the first token's owner.)
      const local = this.hydrationOwners.get(h);
      if (local && local.authGen !== this.authGen) continue;
      const current = this.currentOwner();
      // A serialized entry: the first identity's (`serializedOwner`), never anyone's after a switch.
      if (!local && (this.serializedOwner === null || (this.serializedOwner !== undefined && current !== undefined && current !== this.serializedOwner))) continue;
      const owner = local?.owner ?? this.serializedOwner ?? current;
      if (owner !== undefined && current !== undefined && owner !== current) continue;
      if (!local && this.serializedOwner === undefined && current !== undefined) this.serializedOwner = current;
      const sub = this.subs.get(key);
      if (sub?.confirmed) continue;
      if (sub) {
        // Subscribed already, still loading: show the server's value now (its full value is on its way anyway).
        sub.confirmed = { value: h.value };
        sub.version = h.version;
        sub.epoch = h.epoch || null;
        sub.ik = h.ik || undefined;
        sub.authGen = this.authGen;
        sub.fromHttp = true;
        this.dropLocal(sub);
        this.recompute([sub]);
        continue;
      }
      // The same entry again (a `hydrate()` in render): its snapshot stays the same object.
      if (this.hydrated.get(key)?.query === h) continue;
      // With plugins the server's value is a wire value: shown once a subscription takes it (and `result` ran), or
      // on a server, once `result` ran here (`dehydrate()` still hands over the wire value). Here, not in plugin-run.ts:
      // a chunk that does not load never leaves it `loading` (its outcome shown unless the entry was replaced).
      const e = { query: h, owner, snapshot: px?.result ? LOADING : snapOf("success", h.value) };
      this.hydrated.set(key, e);
      if (px?.result && !this.WS) waits.push((this.out("query", h.fn, h.shard, h.value) as Promise<unknown>).then((v) => snapOf("success", v), (x: unknown) => snapOf("error", undefined, x)).then((s) => void (this.hydrated.get(key) === e && (e.snapshot = s))));
    }
    return waits[0] && Promise.all(waits);
  }

  /**
   * The values handed to `hydrate()` that no subscription took yet. On a server that is what the render read
   * (`useSuspenseQuery` there reads with `fetchForHydration` + `hydrate`): serialize it with `encodeJson` for the
   * browser client's `hydrate()`.
   */
  dehydrate(): HydratedQuery[] {
    return [...this.hydrated.values()].map((h) => h.query);
  }

  /**
   * Until the server answers: the adapter's local result (registered offline query) or cached value — watched when
   * the adapter can (re-run as the replica changes), else computed once.
   */
  private async loadLocal(sub: Sub): Promise<void> {
    const failed = (e: unknown) => {
      this.report(new EmberError("local_query_failed", `${sub.fn}: ${(e as Error).message}`), { shard: sub.shard });
      this.localReady(sub);
    };
    const seq = (sub.localSeq = (sub.localSeq ?? 0) + 1);
    // Only the latest read of this `sub` decides (an identity change starts another): an older one is dropped.
    const latest = () => sub.localSeq === seq;
    try {
      await this.init;
      // A source that replaced another has not said who it is yet: wait for its token instead of running as the last.
      if (this.localQueryIdentity() === undefined && this.authFetcher && !this.tokenKnown) await this.fetchToken().catch(() => null);
      if (!latest()) return;
      const offline = this.offline;
      if (!offline || this.subs.get(sub.key) !== sub || sub.confirmed) return this.localReady(sub);
      const identity = this.localQueryIdentity();
      // Still unknown (the fetch failed, an opaque token): nothing local, never someone else's.
      if (identity === undefined) return this.localReady(sub);
      const request = { shard: sub.shard, fn: sub.fn, args: sub.args, argsJson: sub.argsJson, identity };
      const idGen = this.identityGen;
      // Computed for the identity of this generation: once it changed, the result is someone else's and is dropped.
      const live = () => latest() && this.subs.get(sub.key) === sub && !sub.confirmed && idGen === this.identityGen;
      if (offline.watchQueryLocally) {
        const off = offline.watchQueryLocally(
          request,
          (r) => {
            if (!latest()) return;
            if (!live()) return this.localReady(sub);
            // `undefined`: nothing local any more (cleared, evicted): the sub goes back to loading.
            const next = r ?? null;
            if (next !== sub.local) {
              sub.local = next;
              sub.localGen = idGen;
              this.recompute([sub]);
            }
            this.localReady(sub);
          },
          failed,
        );
        if (live()) sub.unwatchLocal = off;
        else off();
        return;
      }
      const r = await offline.runQueryLocally(request);
      if (!latest()) return;
      if (r && live()) {
        sub.local = r;
        sub.localGen = idGen;
        this.recompute([sub]);
      }
      this.localReady(sub);
    } catch (e) {
      failed(e);
    }
  }

  /** Drops the cached value shown for `sub` (and, from the snapshot cache, the entry itself). */
  private forgetCached(sub: Sub): void {
    const cached = sub.local?.source === "cache";
    this.dropLocal(sub);
    sub.resumeBase = undefined;
    if (cached && this.snapshots) {
      const id = this.cacheIdentity();
      const del = (k: string | null) => {
        try {
          if (k) this.snapshots!.delete(k, sub.key);
        } catch {
          /* best effort */
        }
      };
      if (isThen(id)) void (id as Promise<string | null>).then(del, () => undefined);
      else del(id as string | null);
    }
    this.recompute([sub]);
  }

  /** The server value arrived (or the sub is gone): the local value and its watch are done. */
  private dropLocal(sub: Sub): void {
    sub.local = null;
    const off = sub.unwatchLocal;
    sub.unwatchLocal = undefined;
    if (off) {
      try {
        off();
      } catch {
        /* the adapter is closing */
      }
    }
  }

  /** Hand confirmed values to the offline adapter (in server order), or to the snapshot cache. */
  private persist(subs: Iterable<Sub>): void {
    const offline = this.offline;
    const snaps = this.snapshots;
    if (!offline && !snaps) return;
    for (const sub of subs) {
      if (!sub.confirmed) continue;
      if (!offline) {
        // Only values whose owner is known, with what `resume` needs (never an error: `confirmed` is a value).
        if (sub.owner && sub.epoch && sub.ik !== undefined) {
          try {
            snaps!.set(sub.owner.key, sub.key, { value: sub.confirmed.value, version: sub.version, epoch: sub.epoch, ik: sub.ik, at: Date.now() });
          } catch {
            /* best effort */
          }
        }
        continue;
      }
      // Whose it is comes with the shard's answer, which hands it over (a server render, or HTTP under such a token). Only
      // what the shard sent to a token that does not say who it is, while that is the token, is stored without an owner.
      // (While it is: signed in with such a token, the app calls `setAuth(another source)` and the storage's `clear()`. A
      // patch that comes before that source answers is still of the session that ended: stored, it would outlive the clear.)
      if (!sub.owner && (sub.fromHttp || !opaque(this.token))) continue;
      try {
        const r = offline.applyPatch({
          shard: sub.shard,
          fn: sub.fn,
          args: sub.args,
          argsJson: sub.argsJson,
          value: sub.confirmed.value,
          version: sub.version,
          ...(sub.epoch ? { epoch: sub.epoch } : {}),
          ...(sub.ik !== undefined ? { ik: sub.ik } : {}),
          ...(sub.owner ? { identity: sub.owner.identity } : { ownerUnknown: true as const }),
        });
        if (r && typeof (r as Promise<void>).catch === "function") {
          (r as Promise<void>).catch((e) => this.report(new EmberError("storage_error", `could not persist ${sub.fn}: ${(e as Error).message}`), { shard: sub.shard }));
        }
      } catch (e) {
        this.report(new EmberError("storage_error", `could not persist ${sub.fn}: ${(e as Error).message}`), { shard: sub.shard });
      }
    }
  }

  /** One-shot query on an existing socket with feature "query", otherwise HTTP. Never opens a socket. */
  async query<Q extends QueryReference>(ref: Q, ...rest: ArgsAndOptions<Q, QueryOptions>): Promise<Q["_returnType"]> {
    const [args, opts] = rest as unknown as [Q["_args"] | undefined, QueryOptions | undefined];
    const fn = getFunctionName(ref);
    let a = this.toArgs(args);
    this.checkArgs(fn, a, "queryArgs");
    const routed = this.shardOrWait(opts, ref, a);
    const shard = typeof routed === "string" ? routed : await routed;
    a = this.qArgs(a, fn, shard);
    const conn = this.conns.get(shard);
    // The socket answers as who the shard runs it as: only while that is who is signed in now.
    const gen = this.authGen;
    const idGen = this.identityGen;
    if (conn?.next) this.askNext(conn);
    const current = !!conn && this.runs(conn) && !this.behind(conn);
    const ws = conn ? this.openWs(conn) : null;
    if (opts?.transport !== "http" && conn?.ready && current && ws && (conn.query || opts?.transport === "socket")) {
      const qid = `q${++this.qidCounter}`;
      const frame = stringify({ t: "q", qid, fn, args: a });
      this.clearTimer(conn, "idleTimer");
      const v = await new Promise<Q["_returnType"]>((resolve, reject) => {
        conn.queries.set(qid, {
          resolve,
          reject,
          retry: (why) => {
            // Over HTTP it would run with the token of whoever is signed in now: the caller asked as the identity of
            // `gen` (a sign-in/out since must never answer it with someone else's data).
            if (gen !== this.authGen || idGen !== this.identityGen) return reject(new EmberError("identity_changed", "the signed-in identity changed before the query was answered"));
            // Decode only on fallback, so a caller changing args while q is in flight cannot change the retry.
            const { args } = parse(frame) as Extract<ClientMessage, { t: "q" }>;
            // (Refused there too, no newer token to be had: as it was refused here.)
            void this.http("query", fn, args, shard).then(resolve, (e: EmberError) => reject(why && e.code === "unauthenticated" ? why : e));
          },
        });
        // Feature "batch": in this turn's frame, with the subscriptions and mutations sent alongside.
        if (conn.batch) return this.sendEncoded(conn, frame);
        if (!this.sendFrame(conn, ws, frame)) {
          const pending = conn.queries.get(qid);
          conn.queries.delete(qid);
          pending?.retry();
          this.release(shard);
        }
      });
      return (await this.out("query", fn, shard, v)) as Q["_returnType"];
    }
    return (await this.out("query", fn, shard, await this.http("query", fn, a, shard))) as Q["_returnType"];
  }

  // Only mutateOverHttp brings the refusal list into the bundle.
  private async http(kind: "query" | "action" | "mutation", fn: string, args: Record<string, unknown>, shard: string, by?: Asker, outcome?: typeof httpOutcome): Promise<unknown> {
    const { status, body } = kind === "query" ? await this.postQuery(fn, args, shard) : await this.post(kind, stringify({ fn, args, shard }), kind, by);
    const b = body as { ok?: boolean; value?: unknown; error?: WireErrorLike } | null;
    if (b?.ok === true) return b.value;
    throw errorFromWire({ message: `HTTP ${status}`, ...b?.error }, `http_${status}`, outcome?.(status, b));
  }

  /**
   * `POST /api/<kind>` with the current token, renewed first when it expired or is inside its refresh window. A
   * `401 unauthenticated` (the token expired on the way, or was revoked) fetches a fresh token and sends the call again,
   * once, if the fetcher gave a different one for the same identity (the call ran nothing: the Worker refuses it before
   * the shard; as someone else it is not sent again). Returns the status, the parsed body, whose token it went with
   * (`ownerKey`) and the `authGen` it started under.
   *
   * A refusal marked `revoked: true` (#217 b4, docs/design/auth-refresh.md §5.1; a 401, or a query's or mutation's 400)
   * is retried with a fresh token (`AuthTokenFetcher({ fresh: true })`), and once more, with another fresh token, 2 s
   * after a second such refusal; then the caller sees `unauthenticated` with `revoked: true`.
   */
  /** `REVOKED_HTTP_RETRY_MS`, or less: `close()` ends it at once (no timer outlives the client). */
  private revokedWait(): Promise<void> {
    if (this.closed) return Promise.resolve();
    return new Promise((resolve) => {
      const done = () => {
        clearTimeout(t);
        this.revokedWaits.delete(done);
        resolve();
      };
      const t = setTimeout(done, REVOKED_HTTP_RETRY_MS);
      this.revokedWaits.add(done);
    });
  }

  /** Who a write is asked by. Taken before the call awaits anything. */
  private asker(): Asker {
    return { gen: this.authGen, token: this.whoKnown() ? this.tokenInUse() : undefined };
  }

  /**
   * Refuses a write about to go out with `token` as anyone but who asked for it (`identity_changed`), or from a closed
   * client. Nothing was sent. (Signed out when it was asked and signed in by the same source since: it goes.)
   */
  private checkAsker(by: Asker, token: string | null): void {
    if (by.token === undefined) by.token = token;
    if (this.closed) throw new EmberError("closed", "client closed", undefined, { outcome: "rejected" });
    if (by.gen === this.authGen && (by.token === null || (token !== null && sameKnown(by.token, token)))) return;
    throw new EmberError("identity_changed", "the signed-in identity changed before the call was sent", undefined, { outcome: "rejected" });
  }

  private async post(kind: "query" | "mutation" | "action", payload: string, path: string = kind, by?: Asker): Promise<HttpAnswer> {
    if (!this.fetchImpl) throw new EmberError("no_fetch", "no fetch implementation available");
    const gen = this.authGen;
    // Who a query is asked as (null: nobody knows yet).
    const asked = this.tokenKnown || this.renewing ? this.identityGen : null;
    let token = await this.httpToken(!!by);
    // Whoever the call runs as: a 401 is retried only for them (a renewed JWT), never as someone the fetcher now answers for.
    const idGen = this.identityGen;
    if (!by && asked !== null && asked !== idGen) throw notSent();
    const url = `${this.httpBase}/api/${path}`;
    // An answer that is not Ember's (a redirect, a proxy's, one cut short) says nothing of what ran.
    const bad = (why: string) => new EmberError("bad_response", why, undefined, kind === "query" ? {} : { outcome: "unknown" });
    for (let tries = 0; ; tries++) {
      if (by) this.checkAsker(by, token);
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (token) headers.authorization = `Bearer ${token}`;
      // A fresh fetch started after this send (`tokenSeq` above this) answers past the refusal this send may get.
      const sentAt = this.tokenSeq;
      let res: Response;
      try {
        res = await this.fetchImpl(url, { method: "POST", headers, body: payload, redirect: "manual" });
      } catch (e) {
        // A query sent twice is harmless: only writes have an outcome. An action is not one transaction: never "rejected".
        throw new EmberError("network_error", (e as Error).message ?? "network error", undefined, kind === "query" ? {} : { outcome: "unknown" });
      }
      const redirect = redirected(res, url, !this.options.fetch);
      if (redirect) throw bad(redirect);
      let body: unknown;
      try {
        body = parse(await res.text());
      } catch {
        throw bad(`HTTP ${res.status}: response is not JSON`);
      }
      const refusal = (body as { error?: { code?: unknown; revoked?: unknown } } | null)?.error;
      const unauthenticated = refusal?.code === "unauthenticated";
      const revoked = unauthenticated && (refusal?.revoked === true ? res.status === 401 || res.status === 400 : res.status === 401 && this.options.retryRefusedAuth === true);
      if (token && gen === this.authGen && (revoked ? tries < 2 : tries === 0 && unauthenticated && res.status === 401)) {
        let fresh: string | null;
        if (revoked && tries === 1) {
          // Refused as revoked again: the Auth DO's clock may not have passed the revocation by a second yet.
          await this.revokedWait();
          fresh = this.closed ? null : await this.fetchToken(true, token).catch(() => null);
        } else if (revoked) {
          // Fresh every time: a token another call renewed meanwhile may be a plain one, from before the revocation
          // (fresh fetches in flight are shared all the same). One exception: the current token is the answer of a
          // fresh fetch started after this call was sent (calls refused after it settled share it, not one fetch each).
          const sharedFresh = this.tokenKnown && this.freshApplied > sentAt && this.tokenApplied === this.freshApplied && this.token && this.token !== token ? this.token : null;
          fresh = sharedFresh ?? (await this.fetchToken(true, token).catch(() => null));
          if (fresh === token && gen === this.authGen) {
            // The fetcher had nothing newer yet: the delayed fresh fetch still comes (the last try).
            await this.revokedWait();
            fresh = this.closed ? null : await this.fetchToken(true, token).catch(() => null);
            tries++;
          }
        } else {
          // Single-flight: calls refused together share one renewal (`fetchToken` dedupes those in flight), and one
          // refused after another call renewed it already sends that token, without asking the fetcher again.
          fresh = this.tokenKnown && this.token && this.token !== token ? this.token : await this.fetchToken().catch(() => null);
        }
        if (fresh && fresh !== token && gen === this.authGen && idGen === this.identityGen && (by ? sameKnown : sameOwner)(token, fresh)) {
          token = fresh;
          continue;
        }
      }
      if (revoked || (unauthenticated && res.status === 401)) this.refuse(token);
      // (A batch answers 200 with a refusal in every entry.)
      else if (res.ok && !(body as { results?: Array<{ error?: { code?: unknown } } | null> } | null)?.results?.some?.((x) => x?.error?.code === "unauthenticated")) this.accepted(token);
      return { status: res.status, body, owner: ownerKey(token), authGen: gen, identityGen: this.tokenKnown ? idGen : null };
    }
  }

  /** HTTP queries of `query()` and `fetchForHydration` waiting for the end of their turn, by shard (`flushQueries`). */
  private readonly queryQueue = new Map<string, QueuedQuery[]>();

  /**
   * `POST /api/query` for one query, as one entry of this turn's `POST /api/query/batch` of its shard when others go
   * with it (one request and one shard call, feature "qbatch"): the same answer either way. A lone query, or a runtime
   * without the batch, goes on its own.
   */
  private postQuery(fn: string, args: Record<string, unknown>, shard: string): Promise<HttpAnswer> {
    return new Promise((resolve, reject) => {
      // Encoded now, as the call was made (an argument that cannot be encoded, a cycle, rejects this query alone).
      const encoded = stringify(args);
      if (this.queryBatch === false) return void this.post("query", queryEntry(fn, encoded, shard)).then(resolve, reject);
      let q = this.queryQueue.get(shard);
      if (!q) {
        this.queryQueue.set(shard, (q = []));
        queueMicrotask(() => this.flushQueries(shard));
      }
      q.push({ fn, args: encoded, authGen: this.authGen, identityGen: this.tokenKnown ? this.identityGen : null, resolve, reject });
    });
  }

  /**
   * The turn's HTTP queries of one shard: one `POST /api/query/batch` per `MAX_QUERY_BATCH`, each query answered with
   * its own entry. A refusal of the whole request (an invalid token after the one renewal `post` tries, 429, a server
   * error) is every query's answer, as `{ok: false, error}` with the request's status, as it would have been one by
   * one; a batch too large (413) goes one by one; a runtime that does not serve the batch gets them one by one (and
   * no batch again). A query asked under an identity replaced since (a `setAuth`, a token for someone else) is never
   * sent: it fails with `identity_changed`, here and again before each one-by-one fallback.
   */
  private flushQueries(shard: string): void {
    const current = (i: QueuedQuery) => {
      if (i.authGen === this.authGen && (i.identityGen === null || i.identityGen === this.identityGen)) return true;
      i.reject(notSent());
      return false;
    };
    const items = (this.queryQueue.get(shard) ?? []).filter(current);
    this.queryQueue.delete(shard);
    const alone = (list: QueuedQuery[]) => {
      for (const i of list) if (current(i)) this.post("query", queryEntry(i.fn, i.args, shard)).then(i.resolve, i.reject);
    };
    if (items.length < 2 || this.queryBatch === false) return alone(items);
    for (let k = 0; k < items.length; k += MAX_QUERY_BATCH) {
      const chunk = items.slice(k, k + MAX_QUERY_BATCH);
      const payload = `{"shard":${JSON.stringify(shard)},"queries":[${chunk.map((i) => queryEntry(i.fn, i.args)).join(",")}]}`;
      this.post("query", payload, `query/batch?shard=${encodeURIComponent(shard)}`).then(
        (r) => {
          const b = r.body as { ok?: unknown; results?: unknown; error?: unknown } | null;
          if (b?.ok === true && Array.isArray(b.results) && b.results.length === chunk.length) {
            const results = b.results as unknown[];
            chunk.forEach((i, n) => {
              // Refused as revoked (#217 b4): sent again alone, where `post` retries it with a fresh token.
              const e = results[n] as { ok?: unknown; error?: { revoked?: unknown } } | null;
              if (e?.ok === false && e.error?.revoked === true) {
                // Bound to the identity the batch went as first: one that changed meanwhile is refused, not asked as.
                if (i.identityGen === null) i.identityGen = r.identityGen;
                if (current(i)) this.post("query", queryEntry(i.fn, i.args, shard)).then(i.resolve, i.reject);
                return;
              }
              i.resolve({ ...r, body: results[n] });
            });
            return;
          }
          if (r.status === 401 || r.status === 429 || r.status >= 500) {
            // Each query's own answer, shaped as `POST /api/query` refuses one (never the batch's other fields).
            const body = b && typeof b.error === "object" && b.error !== null ? { ok: false, error: b.error } : { ok: false };
            return chunk.forEach((i) => i.resolve({ ...r, body }));
          }
          // One by one as the identity the batch went as: a query asked before any token was known is bound to it now,
          // so an identity that changed while the batch was in flight is refused, not sent as the new one.
          for (const i of chunk) if (i.identityGen === null) i.identityGen = r.identityGen;
          if (r.status === 413) return alone(chunk);
          this.queryBatch = false;
          alone(chunk);
        },
        (e: unknown) => chunk.forEach((i) => i.reject(e)),
      );
    }
  }

  /**
   * The token for an HTTP call: the current one, unless it expired or is about to (then a fresh one, if the fetcher has
   * it). A source that fails with no token still good: a write (`write`) is not sent; a query goes out as it can (what
   * anyone may read does not depend on the source), and `onError` hears of it.
   */
  private async httpToken(write = false): Promise<string | null> {
    // (The same person's next one is on its way: a write waits for it, and a query only as long as it may come.)
    const { renewing } = this;
    const t = this.tokenInUse();
    if (!renewing && t && !this.refreshDue(t) && !this.expired()) return t;
    const asked = this.fetchToken();
    const seq = this.tokenSeq;
    return await asked.catch((e: unknown) => {
      if (!renewing && t && !this.expired()) return t;
      const why = (e as Error)?.message ?? String(e);
      if (write) throw new EmberError("auth_failed", `the auth token could not be fetched, so the call was not sent: ${why}`, undefined, { outcome: "rejected" });
      this.sourceFailed(seq, `the auth token could not be fetched, so a query was sent ${renewing ? "with the one before" : t ? "with the expired one" : "signed out"}: ${why}`);
      return t;
    });
  }

  // ---------------------------------------------------------------------------------------------- mutations

  /**
   * Run a mutation over the shard's socket. The optimistic update (if any) is applied right away over confirmed
   * results and re-applied on every server change until the result arrives; a rejection rolls it back. A client that
   * cannot open a socket (`realtime` is false) rejects at once with `no_websocket`, and stores nothing: `mutateOverHttp`.
   */
  mutation<M extends MutationReference>(ref: M, ...rest: ArgsAndOptions<M, MutationOptions<M["_args"]>>): Promise<M["_returnType"]> {
    const [args, opts] = rest as unknown as [M["_args"] | undefined, MutationOptions<M["_args"]> | undefined];
    if (this.closed) return Promise.reject(new EmberError("closed", "client closed"));
    if (!this.WS) return Promise.reject(new EmberError("no_websocket", `client.mutation goes over a WebSocket, and this client has none: call ${getFunctionName(ref)} with mutateOverHttp(client, ref, args)`, undefined, { outcome: "rejected" }));
    let a: Record<string, unknown>;
    try {
      // The arguments as they are now: the frame may go out much later (a token to wait for, offline), and the object
      // is the caller's. Not of args the plugin made: it finds what it knows of them by the object (`ownsArgs`).
      a = this.toArgs(args);
      if (!this.px?.ownsArgs?.(a)) a = copyArgs(a);
    } catch (e) {
      return Promise.reject(e);
    }
    // `fromAuth` before the token is known: queued once it is, on the shard of its claim then (kept if it changes later).
    if (this.awaitsToken(ref, opts)) return this.tokenOfCaller().then(() => this.enqueueMutation(ref, a, opts));
    return this.enqueueMutation(ref, a, opts);
  }

  /** Queues a call with `a` itself, never a copy: `mutation()` made one, and a plugin's `retry` gives args it marked. */
  private enqueueMutation<M extends MutationReference>(ref: M, a: Record<string, unknown>, opts: MutationOptions<M["_args"]> | undefined): Promise<M["_returnType"]> {
    if (this.closed) return Promise.reject(new EmberError("closed", "client closed"));
    let shard: string;
    try {
      this.checkArgs(getFunctionName(ref), a, "mutationArgs");
      shard = this.shardOf(opts, ref, a);
    } catch (e) {
      return Promise.reject(e);
    }
    const record: PendingMutationRecord = {
      mid: `${this.sessionId}-${++this.midCounter}`,
      shard,
      fn: getFunctionName(ref),
      args: a,
      createdAt: Date.now(),
      identity: this.localIdentity(),
    };
    const by = this.asker();
    const unnamed = by.token === undefined && !record.identity;
    if (unnamed) record.lastUser = null;
    return new Promise((resolve, reject) => {
      const p: Pending = { record, n: this.midCounter, unnamed, guess: this.storedCurrent, by: { ...by, era: this.token && this.token === this.refused ? -1 : this.opaqueEra }, update: opts?.optimisticUpdate ?? this.options.optimisticUpdates?.[record.fn], authRetried: false, sentAuthSeq: -1, resolve, reject };
      this.pending.push(p);
      this.pendingByMid.set(record.mid, p);
      if (by.token) this.recordUnder(p, by.token);
      const put = () => this.store(record);
      const send = () => {
        const conn = this.ensure(shard);
        if (!conn.ready) return;
        // Behind the ones that go first.
        if (conn.first?.size || conn.looking) p.held = true;
        else this.sendMut(conn, p);
      };
      const px = this.px;
      if (px?.mutationArgs) {
        // Stored and sent once its wire args are ready, after those of every mutation called before it. The optimistic
        // update runs now, with the plugin's `optimisticArgs` (or the app's args), in memory only.
        // Before the hook: a flush it causes (re-entrancy) never sends the app's args, and its place in the order is
        // taken (a mutation the hook itself queues goes after it). Released once it is sent or dropped.
        const before = this.lane;
        let done!: () => void;
        this.lane = new Promise<void>((r) => (done = r));
        p.turn = () => before.then(done);
        // (`drop` releases its place in the order while `p.turn` is set.)
        const fail = (e: unknown) => this.drop(p, plugErr(e));
        try {
          // A throw of the hook drops the call now, before it is stored (by identity: the hook may have queued others
          // meanwhile, and their optimistic recompute may show this call's update).
          const r = px.mutationArgs(a, { kind: "mutation", fn: record.fn, shard });
          p.opt = (!isThen(r) && r.optimisticArgs) || a;
          // A recompute the hook caused (re-entrancy) may have run this update with the app's args: not with these.
          this.overlayCache = null;
          const wire = Promise.resolve(r).then((m) => Promise.all([m.wireArgs, m]));
          // Handled now (its rejection is the call's once the mutations before it are done).
          wire.catch(() => {});
          // Stored and sent in its turn (plugin-run.ts), a server's refusal through the plugin's `retry` from then on.
          void run().then((m) => m.seal(this as never, p, wire, before, fail, put, send, ref, opts), fail);
        } catch (e) {
          fail(e);
        }
      } else put();
      if (p.update) this.recompute();
      const no = opts?.veto?.();
      if (no) return this.drop(p, no as EmberError);
      send();
      // With no network nothing asks whose it is, and the app may be closed before anything does.
      if (unnamed && !this.online) this.init.then(() => this.fetchToken()).catch(() => undefined);
      this.emitState();
    });
  }

  /** Records about to be written, at the end of this turn: as they are then, once. */
  private readonly storing = new Set<PendingMutationRecord>();

  private store(record: PendingMutationRecord): void {
    if (this.storing.has(record)) return;
    this.storing.add(record);
    void Promise.resolve()
      .then(() => {
        this.storing.delete(record);
        // (The user of a source replaced since is nobody's guess.)
        const p = record.lastUser === null && this.pendingByMid.get(record.mid);
        if (p && p.unnamed && p.guess) record.lastUser = (this.offline ? this.storedIdentity : this.lastUser) ?? null;
        return this.storage.put(record);
      })
      .catch((e) => this.report(new EmberError("storage_error", `could not persist mutation: ${(e as Error).message}`), { shard: record.shard }));
  }

  /**
   * Run an action over HTTP (`POST /api/action`). Actions run in the Worker (not queued offline, not optimistic);
   * `shard` is the shard its `ctx.runQuery/runMutation` target by default. Rejects with a typed EmberError. It runs as
   * who called it or not at all: `identity_changed` when someone else signed in (or nobody is) before it was sent,
   * `auth_failed` when the token source fails with no token still good. Refused because its token expired, it is sent
   * again with a newer one only when both are JWTs of the same user; else it rejects with `unauthenticated`.
   */
  async action<A extends ActionReference>(ref: A, ...rest: ArgsAndOptions<A, ShardOptions>): Promise<A["_returnType"]> {
    this.actions++;
    this.emitState();
    try {
      return await this.runAction(ref, ...rest);
    } finally {
      this.actions--;
      this.emitState();
    }
  }

  private async runAction<A extends ActionReference>(ref: A, ...rest: ArgsAndOptions<A, ShardOptions>): Promise<A["_returnType"]> {
    const [args, opts] = rest as unknown as [A["_args"] | undefined, ShardOptions | undefined];
    const by = this.asker();
    const a = this.toArgs(args);
    const fn = getFunctionName(ref);
    this.checkArgs(fn, a, "actionArgs");
    const routed = this.shardOrWait(opts, ref, a);
    const shard = typeof routed === "string" ? routed : await routed;
    const px = this.px;
    return (await this.out("action", fn, shard, await this.http("action", fn, px?.actionArgs ? this.wireArgs(fn, px.actionArgs(a, { kind: "action", fn, shard }) ?? a) : a, shard, by))) as A["_returnType"];
  }

  // ---------------------------------------------------------------------------------------------- optimistic view

  /**
   * Inside a batch frame (`onFrame`): the messages' recomputes wait for its end, where one recompute of what they
   * changed runs. Listeners see the frame's final state once, as after a frame of one message.
   */
  private frameDepth = 0;
  private recomputeDeferred = false;
  private readonly deferredSubs = new Set<Sub>();
  /** Subscriptions whose snapshot shows an optimistic value now. */
  private readonly optimisticSubs = new Set<Sub>();
  /**
   * The last run of the pending optimistic updates: the overlay they built, the pending mutations (and updates) it ran,
   * the token it ran under (`fromAuth` keys follow its claim) and what the updates read (query keys, and functions
   * listed with `getAllQueries`). While those are the same and nothing they read changed, it is reused as it is.
   */
  private overlayCache: { overlay: Map<string, unknown>; ran: Pending[]; updates: Array<OptimisticUpdate | undefined>; token: string | null; keys: Set<string>; fns: Set<string> } | null = null;

  /** Runs of the optimistic updates (each pending mutation's update, once per run): for tests. @internal */
  optimisticRuns = 0;

  /**
   * Rebuild the visible value of `only` (the subscriptions whose confirmed value, local value or error changed), and of
   * every subscription an optimistic layer covers now or covered before: confirmed state + pending updates in order.
   * The updates run again only when the pending mutations changed or a query they read did (an update may read any
   * query): a patch of a query no pending update reads costs only the walk of what it changed. Without `only`, the
   * pending mutations changed.
   */
  private recompute(only?: Sub[]): void {
    if (this.frameDepth > 0) {
      this.recomputeDeferred = true;
      if (only) for (const s of only) this.deferredSubs.add(s);
      return;
    }
    // Only what goes out as who is signed in now (until a new source answers: who was): another user's mutation shows
    // nothing here.
    const as = !this.authFetcher || this.tokenKnown ? this.token : this.tokenBefore;
    const withUpdates = this.pending.filter((p) => p.update && (as === undefined || this.fate(p, as) === "go"));
    let overlay: Map<string, unknown>;
    const cache = this.overlayCache;
    if (!withUpdates.length) {
      overlay = new Map();
      this.overlayCache = null;
    } else if (
      cache &&
      cache.token === this.token &&
      cache.ran.length === withUpdates.length &&
      cache.ran.every((p, i) => p === withUpdates[i] && p.update === cache.updates[i]) &&
      !(only ?? []).some((s) => cache.keys.has(s.key) || cache.fns.has(s.fn))
    ) {
      overlay = cache.overlay;
    } else {
      overlay = this.runUpdates(withUpdates);
    }
    // What can show something else now: what changed, what an update covers, what one covered until now.
    const walk = new Set(only ?? []);
    for (const s of this.optimisticSubs) walk.add(s);
    for (const k of overlay.keys()) {
      const s = this.subs.get(k);
      if (s) walk.add(s);
    }
    const changed: Sub[] = [];
    for (const s of walk) {
      if (this.subs.get(s.key) !== s) {
        this.optimisticSubs.delete(s);
        continue;
      }
      const optimistic = overlay.has(s.key);
      const base = this.view(s);
      const value = optimistic ? overlay.get(s.key) : base?.value;
      const hasValue = optimistic ? value !== undefined : base !== null;
      const error = s.error ?? s.dec?.err;
      const status: QueryStatus = error && !optimistic ? "error" : hasValue ? "success" : "loading";
      const source = !s.confirmed && s.local && status === "success" ? s.local.source : undefined;
      // Tracked before the shortcut below: an optimistic `undefined` shows LOADING (not marked optimistic), so the
      // snapshot may not change when the update goes, yet the subscription shows nothing optimistic any more.
      if (optimistic) this.optimisticSubs.add(s);
      else this.optimisticSubs.delete(s);
      const cur = s.snapshot;
      if (cur.status === status && Object.is(cur.value, value) && cur.error === error && cur.optimistic === optimistic && cur.source === source) continue;
      s.snapshot =
        status === "loading" && !error
          ? LOADING
          : Object.freeze({ status, value, error, optimistic, ...(source && { source }) });
      changed.push(s);
    }
    for (const s of changed) for (const l of [...s.listeners]) l();
  }

  /** Who is signed in moved, and with it whose optimistic values are shown. */
  private recomputeLayers(): void {
    if (this.pending.some((p) => p.update)) this.recompute([]);
  }

  /** Runs the pending optimistic updates in order: the overlay of values they set, and what they read (cached). */
  private runUpdates(withUpdates: Pending[]): Map<string, unknown> {
    const overlay = new Map<string, unknown>();
    const keys = new Set<string>();
    const fns = new Set<string>();
    for (const p of withUpdates) {
      this.optimisticRuns++;
      const defaultShard = p.record.shard;
      // A `fromAuth` query lives on the shard of the current token's claim, whatever shard the mutation was sent to.
      const keyOf = (ref: AnyFunctionReference, args: unknown, o?: ShardOptions) => {
        const a = this.toArgs(args);
        const fn = getFunctionName(ref);
        const shard = this.currentClaimShard(ref, o) ?? routeShard(ref, a, o?.shard, defaultShard) ?? defaultShard;
        // The key the subscription has: its args after plugins' `queryArgs`.
        return this.subKey(shard, fn, stableStringify(this.qArgs(a, fn, shard)));
      };
      const current = (k: string): unknown => {
        keys.add(k);
        const s = this.subs.get(k);
        return overlay.has(k) ? overlay.get(k) : s && this.view(s)?.value;
      };
      const store: OptimisticLocalStore = {
        getQuery: (ref: AnyFunctionReference, ...rest: unknown[]) => current(keyOf(ref, rest[0], rest[1] as ShardOptions | undefined)),
        setQuery: (ref, args, value, o) => {
          overlay.set(keyOf(ref, args, o), value);
        },
        updateQuery: (ref, args, fn, o) => {
          const k = keyOf(ref, args, o);
          const v = current(k);
          if (v !== undefined) overlay.set(k, fn(v));
        },
        getAllQueries: (ref, o) => {
          const fn = getFunctionName(ref);
          const spec = getFunctionShard(ref);
          const claimed = spec?.fromClaim !== undefined && !o?.shard;
          const shard = o?.shard ?? (spec?.fromArg !== undefined ? undefined : claimed ? this.currentClaimShard(ref, o) : defaultShard);
          const out: Array<{ args: Record<string, unknown>; value: unknown }> = [];
          // A claim that cannot be read now (signed out, opaque token): no subscription of it is live.
          if (claimed && shard === undefined) return out;
          fns.add(fn);
          for (const s of this.subsByFn.get(fn) ?? []) {
            if (shard !== undefined && s.shard !== shard) continue;
            keys.add(s.key);
            // The app's args (what `setQuery`/`updateQuery` take back), not the wire's.
            out.push({ args: this.app?.get(s.args) ?? s.args, value: overlay.has(s.key) ? overlay.get(s.key) : this.view(s)?.value });
          }
          return out;
        },
      };
      try {
        // (A copy: it runs again at each recompute, and the record's are what is sent.)
        p.update!(store, copyArgs(p.opt ?? p.record.args), p.record);
      } catch (e) {
        this.report(new EmberError("optimistic_update_failed", (e as Error).message), { shard: defaultShard });
      }
    }
    this.overlayCache = { overlay, ran: withUpdates, updates: withUpdates.map((p) => p.update), token: this.token, keys, fns };
    return overlay;
  }

  // ---------------------------------------------------------------------------------------------- connection state

  connectionState(): ConnectionState {
    return this.stateSnapshot;
  }

  onConnectionStateChange(cb: () => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  /**
   * Called when whoever the client runs as changes: `setAuth` replaced or removed a token source in use (sign-out,
   * account switch) or signed in a session that already ran anonymously, or the fetcher answered for someone else
   * than before (anonymous included: `null`, then a user's token). Not on the first sign-in of a client that has not
   * sent anything yet, nor on the first answer of a new source (`setAuth` told already), nor on a renewed token of the
   * same user. For caches outside the client (`@freecorps/ember-react-query`): what they hold was read for the
   * previous identity.
   */
  onIdentityChange(cb: () => void): () => void {
    this.identityListeners.add(cb);
    return () => this.identityListeners.delete(cb);
  }

  /** `event`: what plugins hear of it (`session`). */
  private emitIdentityChange(event?: ClientSessionEvent): void {
    if (event) this.px?.session?.(event);
    for (const cb of [...this.identityListeners]) {
      try {
        cb();
      } catch (e) {
        console.error("ember: an onIdentityChange listener threw", e);
      }
    }
  }

  private everOpen = false;
  /** Actions under way. */
  private actions = 0;

  private buildState(): ConnectionState {
    const shards: Record<string, ShardConnectionState> = {};
    let connected = true;
    for (const [k, c] of this.conns) {
      shards[k] = c.state;
      if (this.needed(c) && c.state !== "open") connected = false;
    }
    return Object.freeze({ online: this.online, shards: Object.freeze(shards), connected, hasEverConnected: this.everOpen, pendingMutations: this.pending.length, pendingActions: this.actions });
  }

  private emitState(): void {
    const next = this.buildState();
    const prev = this.stateSnapshot;
    const same =
      prev.online === next.online &&
      prev.connected === next.connected &&
      prev.hasEverConnected === next.hasEverConnected &&
      prev.pendingMutations === next.pendingMutations &&
      prev.pendingActions === next.pendingActions &&
      Object.keys(prev.shards).length === Object.keys(next.shards).length &&
      Object.entries(next.shards).every(([k, v]) => prev.shards[k] === v);
    if (same) return;
    this.stateSnapshot = next;
    for (const l of [...this.stateListeners]) l();
  }

  // ---------------------------------------------------------------------------------------------- sockets

  private conn(shard: string): Conn {
    let c = this.conns.get(shard);
    if (!c) {
      c = {
        shard, ws: null, gen: 0, state: this.online ? "idle" : "offline", ready: false, helloSent: false, attempt: 0, epoch: null,
        qids: new Map(), queries: new Map(), retryTimer: null, idleTimer: null, pingTimer: null, deadlineTimer: null,
        authSeq: 0, reauth: null,
      };
      this.conns.set(shard, c);
    }
    return c;
  }

  /** The subscriptions of a shard, in the order they were made (a copy: sending may drop one). */
  private shardSubs(shard: string): Sub[] {
    return [...(this.subsByShard.get(shard) ?? [])];
  }

  private needed(conn: Conn): boolean {
    if (conn.queries.size) return true;
    if (this.chans.has(conn.shard)) return true;
    if (this.subsByShard.get(conn.shard)?.size) return true;
    for (const p of this.pending) if (p.record.shard === conn.shard) return true;
    // Acks waiting for their timer do not keep the socket: they go out before it closes (`release`).
    return !!conn.acking;
  }

  /** Make sure the shard's socket is open or on its way. */
  private ensure(shard: string): Conn {
    const conn = this.conn(shard);
    this.clearTimer(conn, "idleTimer");
    if (!this.closed && this.online && !conn.ws && !conn.retryTimer && conn.state !== "connecting") void this.connect(conn);
    return conn;
  }

  /** Nothing needs the shard any more: close after `idleTimeoutMs`. */
  private release(shard: string): void {
    const conn = this.conns.get(shard);
    if (!conn || this.needed(conn)) return;
    this.emitState();
    if (conn.retryTimer) {
      this.clearTimer(conn, "retryTimer");
      conn.state = this.online ? "idle" : "offline";
      this.emitState();
      return;
    }
    if (!conn.ws || conn.idleTimer) return;
    conn.idleTimer = setTimeout(() => {
      conn.idleTimer = null;
      if (this.needed(conn)) return;
      // Waiting acks (and whatever this turn queued) go out before the close.
      this.flushAcks(conn);
      this.flushOut(conn);
      this.dropSocket(conn);
      conn.state = this.online ? "idle" : "offline";
      this.forgetIdle(conn);
      this.emitState();
    }, this.options.idleTimeoutMs ?? 10_000);
  }

  /**
   * Nothing of `conn` is needed again (no subscription, query or mutation of its shard; acks went out): the entry goes
   * too, or an app with many shards (one per document, per org) keeps one per shard it ever opened. A later call of the
   * shard starts a new one; acks a failed send put back keep it until the next socket sends them. Offline it stays
   * (`connectionState()` shows the shard `offline`) and goes when the network is back.
   */
  private forgetIdle(conn: Conn): void {
    if (!this.online || conn.ws || this.needed(conn)) return;
    if (!conn.acks?.length && !conn.ackTimer && !conn.retryTimer && !conn.reauth && this.conns.get(conn.shard) === conn) this.conns.delete(conn.shard);
  }

  /** Subscriptions can go out on this socket: after `ready`, or right after `hello` when pipelining. */
  private subscribable(conn: Conn): boolean {
    return conn.ready || (conn.helloSent && this.options.pipelineConnect !== false);
  }

  private async connect(conn: Conn): Promise<void> {
    if (!this.WS) {
      this.report(new EmberError("no_websocket", "no WebSocket implementation available"), { shard: conn.shard });
      return;
    }
    this.clearTimer(conn, "retryTimer");
    const gen = ++conn.gen;
    conn.startGen = this.authGen;
    conn.state = "connecting";
    this.emitState();
    if (this.tabsLoading) {
      // The older `multiTab` option: the socket goes through the hub once its module is here.
      await this.tabsLoading;
      if (gen !== conn.gen || conn.ws) return;
    }
    const pipeline = this.options.pipelineConnect !== false;
    let tokenPromise: Promise<string | null>;
    // (`tokenNext`: the source gave it a moment ago, and that is why this socket starts over.)
    const known = conn.tokenNext === true && this.tokenKnown;
    conn.tokenNext = false;
    // (Fresh: in place of the refused one. Another that has come since will do, and refused too, a fresh one is next.)
    const ask = (fresh: boolean) => ((fresh ? this.token !== conn.revoked?.token && this.holds() : known && this.tokenKnown) ? Promise.resolve(this.token) : this.fetchToken(fresh, this.token, fresh));
    const upgrade = this.options.tokenInUpgrade === true;
    if (pipeline && !upgrade) {
      // Pipelined: the socket opens (DNS, TLS, upgrade) while the client still loads its storage (offline adapter,
      // clientId, pending queue); `hello` waits for both the load (it carries the clientId) and the token.
      const fresh = conn.freshNext === true;
      conn.freshNext = false;
      tokenPromise = this.init.then(() => ask(fresh));
      // Handled below; never an unhandled rejection when this attempt is abandoned.
      tokenPromise.catch(() => undefined);
    } else {
      const fresh = conn.freshNext === true;
      conn.freshNext = false;
      tokenPromise = this.init.then(() => ask(fresh));
      for (;;) {
        try {
          // Serial mode: the socket opens only once the token is known.
          await tokenPromise;
          if (gen !== conn.gen || !upgrade || conn.startGen === this.authGen) break;
        } catch (e) {
          if (gen !== conn.gen) return;
          if (!upgrade || conn.startGen === this.authGen) {
            this.report(new EmberError("auth_failed", `auth token fetch failed: ${(e as Error).message}`), { shard: conn.shard });
            this.scheduleRetry(conn);
            return;
          }
        }
        // What the socket is opened with has to be of who is signed in now: the source was replaced meanwhile.
        conn.startGen = this.authGen;
        tokenPromise = this.init.then(() => this.fetchToken());
      }
    }
    if (gen !== conn.gen || conn.ws) return;
    if (this.closed || !this.online || !this.needed(conn)) {
      conn.state = this.online ? "idle" : "offline";
      this.emitState();
      return;
    }
    let ws: WebSocketLike;
    try {
      conn.rumOpenAt = this.rumMark();
      const at = `${this.wsBase}/ws?shard=${encodeURIComponent(conn.shard)}`;
      conn.offered = upgrade ? this.tokenInUse() : undefined;
      conn.offerEnded = false;
      ws = upgrade ? new this.WS(at, upgradeProtocols(this.tokenInUse())) : new this.WS(at);
      conn.shut = conn.hold = undefined;
    } catch (e) {
      this.report(new EmberError("connect_failed", (e as Error).message), { shard: conn.shard });
      this.scheduleRetry(conn);
      return;
    }
    conn.ws = ws;
    // Feature "zframe": binary frames as bytes, not a Blob to read first (a socket that has the property). Its frames
    // are handled in order: a binary one is decoded before what follows it.
    if ("binaryType" in ws) (ws as { binaryType: string }).binaryType = "arraybuffer";
    // Each frame tagged with the identity the socket had when it arrived: a compressed one decoded after an `auth` for
    // someone else (sent meanwhile) carries the previous identity's values. Its `snap`/`patch` are dropped (the shard
    // sends every subscription a fresh `snap` under the new identity, after that `auth`), and so is its channel traffic
    // (`msg`, and the member lists of `joined`/`members`: those channels are joined again, so their list is the one
    // the identity now sees); the rest is handled.
    const inbox = new FrameQueue<string>(
      (text, arrivedAs) => {
        if (conn.ws !== ws) return;
        if (arrivedAs === this.connIdentityKey(conn)) return this.onFrame(conn, text);
        const kept = withoutStale(text);
        if (kept.text !== null) this.onFrame(conn, kept.text);
        if (kept.channels.length) this.chans.resync(conn.shard, kept.channels);
      },
      (e) => {
        if (conn.ws === ws) this.report(new EmberError("bad_frame", `could not decode a compressed frame: ${(e as Error)?.message ?? String(e)}`), { shard: conn.shard });
      },
    );
    let opened = false;
    let settled = false;
    const hello = () => {
      if (conn.ws !== ws || !opened || !settled || conn.helloSent) return;
      // The token of now, not the one this attempt was given: the source may have answered again, or been replaced,
      // while the socket was opening (null while a new source has not answered, but for the same person's).
      const t = this.tokenInUse();
      conn.authGen = this.whoKnown() ? this.authGen : -1;
      const m: ClientMessage = { t: "hello", clientId: this.clientIdValue!, protocol: PROTOCOL_VERSION };
      if (t) m.token = t;
      conn.lastToken = t;
      conn.as = t;
      m.features = this.options.rowDiff !== false ? ["rowdiff", "vdiff", "ident", "query", "ack", "batch", "qbatch", "ephemeral"] : ["ident", "query", "ack", "batch", "qbatch", "ephemeral"];
      if (this.options.zframe && zframeSupported()) m.features.push("zframe");
      if (this.rumWanted) m.features.push("rum");
      this.send(conn, m);
      conn.helloSent = true;
      // Pipelined: the first subscriptions ride with hello (one round trip less to the first snapshot); one whose
      // first value is coming over HTTP follows it, to resume from it.
      // Those whose answer already came wait in `httpFirstDone` for the rest of the shard's, to go out in one frame.
      if (pipeline) {
        const queued = new Set(conn.httpFirstDone ?? []);
        for (const sub of this.shardSubs(conn.shard)) if (!conn.qids.has(sub.qid) && !sub.httpFirst && !sub.localPending && !queued.has(sub)) this.sendSub(conn, sub);
        this.flushHttpFirst(conn);
      }
    };
    tokenPromise.then(
      () => {
        settled = true;
        hello();
      },
      (e: unknown) => {
        if (conn.ws !== ws) return;
        this.report(new EmberError("auth_failed", `auth token fetch failed: ${(e as Error).message}`), { shard: conn.shard });
        this.dropSocket(conn);
        this.scheduleRetry(conn);
      },
    );
    ws.onopen = () => {
      if (conn.ws !== ws) return;
      opened = true;
      hello();
    };
    ws.onmessage = (ev) => {
      if (conn.ws !== ws) return;
      inbox.push(ev.data, this.connIdentityKey(conn));
    };
    ws.onclose = (ev?: { code?: number }) => {
      if (conn.ws !== ws) return;
      if (ev?.code === 1013) conn.slowed = true;
      this.onSocketGone(conn);
    };
    ws.onerror = () => {
      /* a close event follows */
    };
  }

  private scheduleRetry(conn: Conn): void {
    // A listener told that the socket went (a channel's) asked for something, and the next one is opening already.
    if (conn.ws) return;
    if (this.closed || !this.online || !this.needed(conn)) {
      conn.state = this.online ? "idle" : "offline";
      this.emitState();
      return;
    }
    let delay: number;
    if (conn.quickRetry) {
      // The attempt in flight when the network came back failed: retry soon (`onConnectivity`).
      conn.quickRetry = false;
      delay = this.spreadDelay();
    } else {
      const b = this.options.backoff ?? {};
      const initial = b.initialMs ?? 250;
      const max = b.maxMs ?? 30_000;
      const factor = b.factor ?? 2;
      const cap = Math.min(max, initial * factor ** Math.min(conn.attempt, 32));
      delay = Math.round(cap / 2 + (this.random() * cap) / 2);
      conn.attempt++;
    }
    // (Before the backoff, whose jitter spreads those who were refused together.)
    this.retryIn(conn, delay + this.heldFor(conn));
    this.emitState();
  }

  private retryIn(conn: Conn, delay: number): void {
    conn.forSource = this.tokenWait() > 0;
    conn.state = "waiting";
    this.clearTimer(conn, "retryTimer");
    conn.retryTimer = setTimeout(() => {
      conn.retryTimer = null;
      // (Not for the Worker's wait: with the clock set back that one has no end of its own.)
      const rest = this.tokenWait();
      if (rest) this.retryIn(conn, rest);
      else void this.connect(conn);
    }, delay);
  }

  /** How long the source would have no token for a socket. */
  private tokenWait(): number {
    return this.holds() ? 0 : this.sourceWait();
  }

  /** How long the Worker would still refuse a socket, or the source would have no token for it. */
  private heldFor({ hold }: Conn): number {
    return Math.max(hold ? Math.min(MAX_HOLD_MS, hold.until - Date.now()) : 0, this.tokenWait());
  }

  /**
   * Every client of an app sees the network (or the screen) come back at about the same time: a random delay (up to
   * `RECONNECT_SPREAD_MS`, or `backoff.initialMs` when smaller) spreads their reconnects instead of a thundering herd
   * on the shard. Not the backoff itself: the network is back, so the wait stays short.
   */
  private spreadDelay(): number {
    return Math.round(this.random() * Math.min(RECONNECT_SPREAD_MS, this.options.backoff?.initialMs ?? RECONNECT_SPREAD_MS));
  }

  /** Socket closed (by the server, the network or us): forget socket-scoped state and retry if still needed. */
  private onSocketGone(conn: Conn): void {
    this.detachSocket(conn);
    // (Another token came between the refusal and the end of the socket.)
    if (!conn.ws && this.reopens(conn)) return this.restart(conn, conn.attempt + 1);
    this.scheduleRetry(conn);
  }

  private detachSocket(conn: Conn): WebSocketLike | null {
    const ws = conn.ws;
    conn.ws = null;
    if (conn.steadyTimer) clearTimeout(conn.steadyTimer);
    conn.steadyTimer = null;
    conn.ready = false;
    conn.helloSent = false;
    conn.ident = false;
    conn.query = false;
    conn.authGen = -1;
    conn.ack = false;
    conn.batch = false;
    if (conn.ephemeral) this.chans.onGone(conn.shard);
    conn.ephemeral = false;
    // The turn's frame is never sent: the acks it carries wait again with the others (the rest goes out again from
    // the subscriptions and pending mutations on the next socket).
    if (conn.out) this.restoreAcks(conn, conn.out.acks, conn.out.ackVersion);
    conn.out = undefined;
    conn.failedWs = undefined;
    conn.authRefused = undefined; // the next socket subscribes everything again
    conn.batchPipelined = undefined;
    conn.lastToken = undefined;
    conn.as = conn.next = conn.fence = conn.doubt = conn.claims = undefined;
    conn.unsure = false;
    conn.tokenRefused = false;
    if (conn.revokedTimer) clearTimeout(conn.revokedTimer);
    conn.revokedTimer = null;
    conn.revokedRetry?.done("gone");
    conn.colo = undefined; // RUM: the next socket may land in another colo; samples wait for its `ready`
    conn.rumPingAt = undefined; // its pong never comes
    // Waiting acks stay: the next socket of the same identity sends them (`onReady`).
    if (conn.ackTimer) clearTimeout(conn.ackTimer);
    conn.ackTimer = null;
    conn.ikPipelined = undefined;
    conn.ikRefusals = 0;
    conn.httpFirsts = 0;
    conn.gen++;
    conn.qids.clear();
    const queries = [...conn.queries.values()];
    conn.queries.clear();
    for (const q of queries) {
      if (this.closed) q.reject(new EmberError("closed", "client closed"));
      else q.retry();
    }
    this.clearTimer(conn, "pingTimer");
    this.clearTimer(conn, "deadlineTimer");
    if (ws) {
      ws.onopen = ws.onmessage = ws.onclose = ws.onerror = null;
    }
    return ws;
  }

  private dropSocket(conn: Conn): void {
    const ws = this.detachSocket(conn);
    try {
      ws?.close(1000, "client");
    } catch {
      /* ignore */
    }
  }

  /** Close and reopen right away (identity change before `ready`, a refused `hello`), with the token known now. `attempt`: how many tries count. */
  private restart(conn: Conn, attempt = 0): void {
    this.dropSocket(conn);
    conn.attempt = attempt;
    if (this.needed(conn) && this.online && !this.closed) {
      conn.tokenNext = true;
      void this.connect(conn);
    } else {
      conn.tokenNext = false; // by the time it connects the token may have ended
      conn.state = this.online ? "idle" : "offline";
      this.emitState();
    }
  }

  private clearTimer(conn: Conn, k: "retryTimer" | "idleTimer" | "pingTimer" | "deadlineTimer" | "revokedTimer"): void {
    const t = conn[k];
    if (t) clearTimeout(t);
    conn[k] = null;
  }

  /**
   * Frames may be batched on this socket: feature "batch" confirmed, or (pipelined, before `ready`) not refused by
   * the last server of this shard. Before `ready` that is optimistic: `onReady` falls back when the server says no.
   */
  private batching(conn: Conn): boolean {
    return conn.batch === true || (!conn.ready && conn.helloSent && conn.serverBatch !== false);
  }

  /** The current socket, while frames can go out on it (open, and no `send` on it threw). */
  private openWs(conn: Conn): WebSocketLike | null {
    const ws = conn.ws;
    return ws && ws.readyState === OPEN && conn.failedWs !== ws ? ws : null;
  }

  private send(conn: Conn, m: ClientMessage | LastWords | typeof PING): void {
    const ws = this.openWs(conn);
    if (!ws) return;
    if (m === PING) return void this.sendFrame(conn, ws, PING);
    this.sendEncoded(conn, stringify(m), m.t === "sub" ? String(m.qid) : undefined, m.t === "unsub" ? String(m.qid) : undefined, undefined, m.t === "mut" ? m.mid : undefined);
  }

  private sendEncoded(conn: Conn, frame: string, subQid?: string, unsubQid?: string, ack?: { mids: Id[]; version: number | undefined }, mid?: Id): void {
    const ws = this.openWs(conn);
    if (!ws) {
      if (ack) this.restoreAcks(conn, ack.mids, ack.version);
      return;
    }
    if (!this.batching(conn)) {
      if (conn.out) this.flushOut(conn); // never reorder
      if (!this.sendFrame(conn, ws, frame) && ack) this.restoreAcks(conn, ack.mids, ack.version);
      return;
    }
    // Feature "batch": one frame per turn (a burst of mutations is one Durable Object event, not one per mutation).
    let q = conn.out;
    // Before the size check: a `sub` that left no room for its `unsub` is still cancelled, not flushed alone.
    const at = q && unsubQid !== undefined ? q.subAt.get(unsubQid) : undefined;
    if (q && unsubQid !== undefined && at !== undefined) {
      // Its `sub` is in this same frame: neither goes out (the shard would build and drop that snapshot for nothing).
      q.subAt.delete(unsubQid);
      q.bytes -= (q.frames[at] ?? "").length + 1;
      q.frames[at] = "";
      q.subs.splice(q.subs.indexOf(unsubQid), 1);
      conn.ikPipelined?.delete(unsubQid);
      return;
    }
    if (q && q.bytes + frame.length > MAX_BATCH_BYTES) {
      this.flushOut(conn);
      q = undefined;
    }
    if (!q) {
      conn.out = q = { frames: [], bytes: 2, subs: [], unsubs: [], muts: new Map(), subAt: new Map(), acks: [] };
      const gen = conn.gen;
      // Two microtasks: an unsubscribe deferred by one (`addListener`'s) lands in the same frame as the `sub` that
      // replaces it (a pinned page, a `fromAuth` store moving shards), and the shard handles both in one event.
      queueMicrotask(() =>
        queueMicrotask(() => {
          if (conn.gen === gen && conn.out === q) this.flushOut(conn);
        }),
      );
    }
    if (mid !== undefined) q.muts.set(mid, q.frames.length);
    if (subQid !== undefined) q.subAt.set(subQid, q.frames.length);
    q.frames.push(frame);
    q.bytes += frame.length + 1;
    if (subQid !== undefined) q.subs.push(subQid);
    if (unsubQid !== undefined) q.unsubs.push(unsubQid);
    if (ack) {
      for (const mid of ack.mids) q.acks.push(mid);
      q.ackVersion = minVersion(q.ackVersion, ack.version);
    }
    if (q.frames.length >= MAX_BATCH_MESSAGES) this.flushOut(conn);
  }

  private flushOut(conn: Conn): void {
    const q = conn.out;
    conn.out = undefined;
    const ws = this.openWs(conn);
    if (!q) return;
    // Mutations dropped since they were queued (`drop`: discarded, another identity) and `sub`s cancelled by their
    // `unsub` left an empty slot.
    if (q.frames.includes("")) q.frames = q.frames.filter((f) => f !== "");
    if (!ws) {
      // Closed before its close event ran (`detachSocket` will find no frame): its acks wait again.
      this.restoreAcks(conn, q.acks, q.ackVersion);
      return;
    }
    // Acks waiting for their timer ride along (one frame, one Durable Object event, instead of one more later).
    let taken: Id[] = q.acks;
    let takenVersion: number | undefined = q.ackVersion;
    if (conn.batch && conn.acks?.length && this.ackable(conn)) {
      const version = conn.ackVersion;
      takenVersion = minVersion(takenVersion, version);
      const acks = this.takeAcks(conn);
      for (let i = 0; i < acks.length; i++) {
        const f = stringify(acks[i]);
        if (q.frames.length >= MAX_BATCH_MESSAGES || q.bytes + f.length + 1 > MAX_BATCH_BYTES) {
          // No room: the rest waits for the next frame or its timer (still flushed early on a busy shard: the
          // oldest version of the whole lot is a lower bound for the rest).
          conn.acks = acks.slice(i).flatMap((m) => m.mids);
          conn.ackVersion = version;
          this.armAckTimer(conn);
          break;
        }
        q.frames.push(f);
        q.bytes += f.length + 1;
        taken = taken.concat(acks[i]!.mids);
      }
    }
    if (!q.frames.length) return;
    if (q.frames.length > 1 && !conn.ready) {
      // Before `ready`: the server may not speak "batch" (see `onReady`).
      const bp = (conn.batchPipelined ??= { arrays: 0, qids: new Set(), unsubs: new Set() });
      bp.arrays++;
      for (const qid of q.subs) bp.qids.add(qid);
      for (const qid of q.unsubs) bp.unsubs.add(qid);
    }
    if (!this.sendFrame(conn, ws, q.frames.length === 1 ? q.frames[0]! : `[${q.frames.join(",")}]`) && taken.length) {
      // Not sent: the acks it carried (its own `ack` messages and the ones that rode along) wait again, for the next
      // socket of the same identity (`onReady`).
      this.restoreAcks(conn, taken, takenVersion);
    }
  }

  /** Acks a lost frame carried, waiting again (before the ones that came in meanwhile). */
  private restoreAcks(conn: Conn, mids: Id[], version: number | undefined): void {
    if (!mids.length) return;
    conn.acks = mids.concat(conn.acks ?? []);
    conn.ackVersion = minVersion(conn.ackVersion, version);
  }

  /**
   * A `send` that throws lost the frame. A close event usually follows, but not always (a socket the platform still
   * reports open): the socket is dropped right after this turn so the usual recovery runs anyway (one-shot queries
   * go over HTTP, subscriptions and pending mutations go out again on the next socket). Returns whether it went out.
   */
  private sendFrame(conn: Conn, ws: WebSocketLike, frame: string): boolean {
    if (conn.failedWs === ws) return false;
    try {
      ws.send(frame);
      conn.sentAt = Date.now();
      return true;
    } catch {
      // Nothing else goes out on it, even later in this loop (`openWs`).
      conn.failedWs = ws;
      queueMicrotask(() => {
        if (conn.ws !== ws) return; // the close event came first
        this.dropSocket(conn);
        this.scheduleRetry(conn);
      });
      return false;
    }
  }

  private sendSub(conn: Conn, sub: Sub): void {
    // Signed out for as long as a fresh token takes, or a new source has not answered: what it would get is not the
    // signed-in user's.
    const foreign = this.foreign(conn);
    if (foreign || (conn.revokedRetry && conn.lastToken && !conn.next && conn.as === null)) {
      (conn.authRefused ??= new Set()).add(sub);
      if (foreign) this.askNext(conn);
      return;
    }
    conn.qids.set(sub.qid, sub);
    sub.sentAuthSeq = conn.authSeq;
    const m: ClientMessage = { t: "sub", qid: sub.qid, fn: sub.fn, args: sub.args };
    // A value fetched over HTTP for this connection (`httpFirst`) carries the epoch the server checks.
    const epochOk = sub.epoch === conn.epoch || (sub.fromHttp === true && !conn.ready);
    sub.resumeBase = undefined;
    sub.resumeOffered = undefined;
    sub.awaitingReply = true;
    const l = sub.local;
    if (sub.confirmed && sub.epoch && epochOk && sub.authGen === this.authGen && !sub.error) {
      m.resume = { version: sub.version, epoch: sub.epoch };
      sub.resumeOffered = { value: sub.confirmed.value, authSeq: conn.authSeq };
      // Feature "ident": the server keeps no identity row per snapshot; without the tag it sends a full snap.
      // Before `ready` (pipelined) the tag goes optimistically: only an "ident" server of this epoch gave it.
      if (sub.ik !== undefined && (conn.ident || !conn.ready)) {
        m.resume.ik = sub.ik;
        if (!conn.ready) (conn.ikPipelined ??= new Set()).add(sub.qid);
      }
    } else if (!sub.confirmed && !sub.error && l && typeof l.version === "number" && l.epoch && l.ik && (l.epoch === conn.epoch || !conn.ready) && (conn.ident || !conn.ready)) {
      // A value stored for this identity (offline adapter, snapshot cache), or a local run the adapter found equal to
      // it (`source: "local"` with `version`): `unchanged` makes it the confirmed value; under another identity (its
      // tag differs), another epoch or after changes, the shard sends the full value.
      m.resume = { version: l.version, epoch: l.epoch, ik: l.ik };
      if (!conn.ready) (conn.ikPipelined ??= new Set()).add(sub.qid);
      sub.resumeBase = { value: l.value, ik: l.ik };
      sub.resumeOffered = { value: l.value, authSeq: conn.authSeq };
    }
    this.send(conn, m);
  }

  /** Asks the shard for `sub` again. Under a new qid: what it still says of the old one is about nothing any more. */
  private subAgain(conn: Conn, sub: Sub): void {
    this.send(conn, { t: "unsub", qid: sub.qid });
    conn.qids.delete(sub.qid);
    sub.qid = this.nextQid();
    this.sendSub(conn, sub);
  }

  /**
   * What becomes of a mutation on a socket that runs as `as`: it goes only as who called it. One called signed out goes
   * as who signed in since, unless it went out already (its answer was lost: it may have run).
   */
  private fate(p: Pending, as: string | null): "go" | "wait" | "drop" {
    const { by, record } = p;
    if (record.identity) {
      const now = as ? jwtIdentity(as) : null;
      return !now ? "wait" : sameIdentity(record.identity, now) ? "go" : "drop";
    }
    if (as && record.sentSignedOut) return "drop";
    if (!by && record.tokenHash !== undefined) {
      // An earlier session's, called under a token that does not say whose it is: only that one is the same user's.
      return !as ? "wait" : opaque(as) && this.hashOf(as) === record.tokenHash ? "go" : "drop";
    }
    if (!by?.token) return "go";
    // Called under a token that does not say whose it is: once its source was replaced, or it was refused for good, the
    // next one may be anyone's.
    return !as ? "wait" : by.token !== as && (by.gen !== this.authGen || by.era !== this.opaqueEra) ? "drop" : "go";
  }

  private sendMut(conn: Conn, p: Pending): void {
    // Plugins: its wire args are not ready yet (sent when they are).
    if (p.turn) return;
    p.held = true;
    // Only ever on a socket that the shard runs as who is signed in now, never one that was only told to.
    if (!this.runs(conn)) return this.askNext(conn);
    const fate = this.fate(p, conn.as ?? null);
    if (fate === "drop") this.drop(p);
    if (fate !== "go") return void conn.first?.delete(p);
    if (p.restored && this.storage.has && !(conn.looking as ReadonlySet<Pending> | undefined)?.has(p)) return void this.lookUp(conn);
    p.held = false;
    p.out = true;
    conn.first?.delete(p);
    p.open = (p.open ?? 0) + 1;
    const { record } = p;
    if (!record.identity && !record.sentSignedOut && !p.by?.token) {
      // Called signed out: from now on it is whose it goes as.
      if (!conn.as) record.sentSignedOut = true;
      else {
        record.identity = jwtIdentity(conn.as);
        p.by = { gen: this.authGen, token: conn.as, era: this.opaqueEra };
        this.recordUnder(p, conn.as);
      }
      this.store(record);
    } else if (opaque(conn.as) && record.tokenHash !== this.hashOf(conn.as)) {
      // Another token of the source it was called under: the same user's.
      this.recordUnder(p, conn.as);
      this.store(record);
    }
    p.sentAuthSeq = conn.authSeq;
    p.ig = p.ig == null && conn.lastToken === this.token && this.identityGen;
    // RUM: at most one mark per mutation in flight (a resend restarts it); bounded, in case one never settles.
    if (this.rumWanted && (this.rumMutAt.size < RUM_MAX_IN_FLIGHT || this.rumMutAt.has(p.record.mid))) {
      this.rumMutAt.set(p.record.mid, this.rumMark()!);
    }
    this.send(conn, { t: "mut", mid: p.record.mid, fn: p.record.fn, args: p.record.args });
  }

  /** Something waits to know who the socket runs as: asks the shard (once per `auth`), or the token source. */
  private askNext(conn: Conn): void {
    if (conn.next) conn.next.mark ??= this.marker(conn);
    else if (this.authFetcher && !this.tokenKnown && !this.tokenInFlight) void this.reauthAll();
  }

  /**
   * Takes a pending mutation out for good (never sent again): out of storage, its optimistic effect rolled back. By
   * default because who called it is not signed in any more; null: another tab settled it, nobody is told.
   */
  private drop(p: Pending, error?: EmberError | null): void {
    if (this.pendingByMid.get(p.record.mid) !== p) return;
    const ran = mayHaveRun(p);
    if (error === undefined) error = new EmberError("identity_changed", ran ? "called as another identity; it was not sent again, and may have run before" : "called as another identity: it was not sent", undefined, { outcome: ran ? "unknown" : "rejected" });
    this.pendingByMid.delete(p.record.mid);
    this.rumMutAt.delete(p.record.mid);
    // Still in this turn's frame (not on the socket yet): it never goes out.
    const conn = this.conns.get(p.record.shard);
    const q = conn?.out;
    const at = q?.muts.get(p.record.mid);
    if (q && at !== undefined) {
      q.muts.delete(p.record.mid);
      q.bytes -= q.frames[at]!.length + 1;
      q.frames[at] = "";
    }
    p.turn?.();
    const i = this.pending.indexOf(p);
    if (i >= 0) this.pending.splice(i, 1);
    if (error)
      void Promise.resolve()
        .then(() => this.storage.remove(p.record.mid))
        .catch(() => undefined);
    if (p.update) this.recompute();
    if (error) p.reject(error);
    this.emitState();
    conn?.first?.delete(p);
    // Nothing left for this shard: its socket may go, as after a settled mutation.
    this.release(p.record.shard);
  }

  /**
   * Drops every queued mutation (sign-out on a shared device, "discard offline changes"): none of them is sent, each
   * caller's promise rejects with `discarded`, optimistic effects roll back. Returns how many were dropped.
   */
  async discardPending(): Promise<number> {
    await this.init.catch(() => undefined);
    // (With the plugins' `retry` calls in flight: their callers rejected now, their outcome ignored.)
    const all = [...this.pending, ...(this.rt ?? [])];
    for (const p of all) {
      const e = new EmberError("discarded", "pending mutation discarded");
      typeof p == "function" ? p(e) : this.drop(p, e);
    }
    return all.length;
  }

  /** Another identity signed in: what an earlier one queued is dropped (it would otherwise run as the new one). */
  private dropForeign(id: LocalIdentity): void {
    for (const p of [...this.pending]) {
      const owner = p.record.identity;
      // One already on a socket ran (or runs) as its own identity: its answer settles it. Should it need resending
      // (a reconnect), `sendMut` drops it then, since that socket runs as someone else.
      if (owner && !sameIdentity(owner, id) && p.sentAuthSeq < 0) this.drop(p);
    }
  }

  // ---------------------------------------------------------------------------------------------- heartbeat

  private armPing(conn: Conn): void {
    const hb = this.options.heartbeat;
    if (hb === false || !conn.ready) return;
    this.clearTimer(conn, "pingTimer");
    const interval = hb?.intervalMs ?? 25_000;
    const quiet = Math.round(interval * (1 - this.random() / 5));
    // A joined channel caps every arm (after a pong too) at the keepalive deadline, from the last frame sent.
    if (this.chans.joined(conn.shard) && quiet > CHANNEL_KEEPALIVE_MS) {
      return this.pingAfter(conn, quiet, Math.max(0, Math.min(quiet, CHANNEL_KEEPALIVE_MS - (Date.now() - (conn.sentAt ?? 0)))));
    }
    this.pingAfter(conn, quiet);
  }

  /**
   * The socket's first channel was just joined: a ping armed for later than the channel keepalive (a `heartbeat`
   * interval above it) is moved up to that deadline, counted from the last frame sent, so the shard hears from the
   * socket before its TTL. The interval stays as configured otherwise (and when no channel is joined).
   */
  private keepaliveNow(conn: Conn): void {
    const hb = this.options.heartbeat;
    if (hb === false || !conn.ready || !conn.pingTimer || conn.deadlineTimer) return;
    const interval = hb?.intervalMs ?? 25_000;
    if (interval <= CHANNEL_KEEPALIVE_MS) return;
    this.clearTimer(conn, "pingTimer");
    const quiet = Math.round(interval * (1 - this.random() / 5));
    this.pingAfter(conn, quiet, Math.max(0, Math.min(quiet, CHANNEL_KEEPALIVE_MS - (Date.now() - (conn.sentAt ?? 0)))));
  }

  /**
   * Pings after `quiet` ms with no frame from the server. Any frame counts as liveness (`heard` only stamps the
   * time, no timer per frame): one heard meanwhile pushes the ping to `quiet` ms after it.
   */
  private pingAfter(conn: Conn, quiet: number, ms = quiet): void {
    const armedAt = Date.now();
    conn.pingTimer = setTimeout(() => {
      conn.pingTimer = null;
      const now = Date.now();
      const heardAt = conn.heardAt ?? 0;
      const since = now - heardAt;
      // Joined channels: the shard closes a member whose socket *sent* nothing for a while (EPHEMERAL_TTL_MS, 90 s).
      // Frames coming in do not count for that, frames going out (a publish, a state update, any other) do: a socket
      // that only listens to a busy channel pings every interval, one that also talks never needs to.
      const keep = this.chans.joined(conn.shard) ? Math.min(quiet, CHANNEL_KEEPALIVE_MS) : Infinity;
      const sinceSent = now - (conn.sentAt ?? 0);
      if (heardAt > armedAt && since < quiet && sinceSent < keep) return this.pingAfter(conn, quiet, Math.min(quiet - since, keep - sinceSent));
      this.ping(conn);
    }, ms);
  }

  private ping(conn: Conn): void {
    const hb = this.options.heartbeat;
    if (hb === false || !conn.ready || conn.deadlineTimer) return;
    this.clearTimer(conn, "pingTimer");
    // One measured ping at a time: pongs come back in order, so the first one answers the mark taken first (a ping sent
    // while one is out, after a frame cleared its deadline, is not measured).
    // Through the leader tab's shared socket (`multiTab`), the leader answers the ping itself: not a shard round trip.
    if (conn.rumPingAt === undefined && (conn.ws as { relayed?: unknown } | null)?.relayed !== true) conn.rumPingAt = this.rumMark();
    this.send(conn, PING);
    conn.deadlineTimer = setTimeout(() => {
      conn.deadlineTimer = null;
      // Half-open socket: drop it and reconnect like after any close.
      this.dropSocket(conn);
      conn.attempt = 0;
      this.scheduleRetry(conn);
    }, hb?.timeoutMs ?? 10_000);
  }

  /** Any frame proves the socket alive. */
  private heard(conn: Conn): void {
    conn.heardAt = Date.now();
    if (!conn.deadlineTimer) return;
    this.clearTimer(conn, "deadlineTimer");
    this.armPing(conn);
  }

  // ---------------------------------------------------------------------------------------------- connectivity

  private onConnectivity(e: ConnectivityEvent): void {
    if (this.closed) return;
    if (e === "background") this.hidden = true;
    else if (e === "foreground") this.hidden = false;
    // Hidden / backgrounded (the OS may kill the socket any time now): acks waiting for their timer go now, and the
    // snapshot cache is written with the current versions (the page may not come back).
    if (e === "background") {
      this.flushSnapshots();
      return this.flushAllAcks();
    }
    if (e === "offline") {
      this.online = false;
      for (const conn of this.conns.values()) {
        this.dropSocket(conn);
        this.clearTimer(conn, "retryTimer");
        conn.quickRetry = false;
        conn.state = "offline";
      }
      this.emitState();
      return;
    }
    if (e === "online" || e === "foreground") {
      this.online = true;
      if (this.refreshOwed && !this.hidden) {
        this.refreshOwed = false;
        this.askDue();
      }
      for (const conn of this.conns.values()) {
        if (!this.needed(conn)) {
          if (conn.state === "offline") conn.state = "idle";
          // Went idle while offline: nothing of it left, so it leaves the list now.
          if (!conn.ws && !conn.idleTimer) this.forgetIdle(conn);
          continue;
        }
        if (conn.ws && conn.ready) {
          // Back from background: a quick ping finds a socket the OS killed silently.
          if (e === "foreground") this.ping(conn);
          continue;
        }
        conn.attempt = 0;
        if (conn.ws || conn.state === "connecting") {
          // An attempt is in flight (socket opening, or the token still loading): it goes on, and if it fails its
          // retry is the short spread below, not the backoff (the network is back).
          conn.quickRetry = true;
          continue;
        }
        this.retryIn(conn, this.heldFor(conn) + this.spreadDelay());
      }
      this.emitState();
    }
  }

  // ---------------------------------------------------------------------------------------------- frames

  private onFrame(conn: Conn, data: unknown): void {
    this.heard(conn);
    if (typeof data !== "string") return;
    if (data === PONG) {
      if (conn.rumPingAt !== undefined) this.rumRecord("rtt", conn.shard, conn.colo, conn.rumPingAt);
      conn.rumPingAt = undefined;
      return;
    }
    let parsed: ServerMessage | ServerMessage[];
    try {
      parsed = parse(data) as ServerMessage | ServerMessage[];
    } catch {
      this.report(new EmberError("bad_frame", "server sent invalid JSON"), { shard: conn.shard });
      return;
    }
    if (!Array.isArray(parsed)) return this.onMessage(conn, parsed);
    // Feature "batch": the messages of one server turn, in order. A handler may replace the socket (restart).
    // One recompute for the whole frame (every `snap`/`patch` would otherwise re-run every optimistic update and walk
    // every subscription): it runs before any Promise settled by these messages resumes its caller.
    const gen = conn.gen;
    this.frameDepth++;
    try {
      for (const m of parsed) {
        if (conn.gen !== gen) break;
        this.onMessage(conn, m);
      }
    } finally {
      this.frameDepth--;
      if (this.frameDepth === 0 && this.recomputeDeferred) {
        this.recomputeDeferred = false;
        const subs = [...this.deferredSubs];
        this.deferredSubs.clear();
        this.recompute(subs);
      }
    }
  }

  private onMessage(conn: Conn, m: ServerMessage): void {
    // Feature "ephemeral": channel frames (and an `err` about a channel).
    // `onMessage` takes every one of these (also for a channel this client no longer has); only an `err` without `ch`
    // goes on to the switch. While the socket runs as the user before (`foreign`) they are nobody's here: the channels
    // join again as who comes next.
    if ((m.t === "joined" || m.t === "members" || m.t === "msg" || m.t === "left" || m.t === "published" || (m.t === "err" && m.ch !== undefined)) && (this.foreign(conn) || this.chans.onMessage(conn.shard, m))) return;
    const { doubt } = conn;
    if (doubt?.mark && m.t === "err" && m.qid === doubt.mark) {
      conn.doubt = undefined;
      // Refused as expired: it is the end of the token of the last `auth`.
      if (m.code === "auth_expired") this.onMessage(conn, doubt.said!);
      return;
    }
    if ("qid" in m && m.qid !== undefined && this.answered(conn, String(m.qid), m.t === "snap" && !("ik" in m && m.ik === VISITOR_TAG))) return;
    switch (m.t) {
      case "ready":
        return this.onReady(conn, m);
      case "snap": {
        const sub = conn.qids.get(String(m.qid));
        if (!sub) return;
        // The value of the user before, for one who may be someone else.
        if (this.foreign(conn)) return this.subAgain(conn, sub);
        let promoted = false;
        if (m.unchanged) {
          // `unchanged` is about the value that `sub` offered, nothing else: a value shown since (`hydrate()` while
          // loading) is not what the shard checked.
          // Nor is it about the identity the socket runs as now if an `auth` frame went after that `sub`: the shard
          // checked the offer under the identity before it (an account switch), so it says nothing for this one.
          const offered = conn.authSeq === sub.resumeOffered?.authSeq ? sub.resumeOffered : undefined;
          const base = sub.resumeBase;
          if (sub.confirmed && offered && Object.is(sub.confirmed.value, offered.value)) {
            // still the value it resumed from
          } else if (base && offered && Object.is(base.value, offered.value)) {
            // The cached value it resumed from is current: it is the confirmed value now.
            sub.confirmed = { value: base.value };
            sub.ik = base.ik;
            promoted = true;
            this.dropLocal(sub);
          } else {
            // Nothing to keep (the cached value was dropped meanwhile, another one is shown, or the identity changed):
            // ask again, for the full value.
            return this.subAgain(conn, sub);
          }
        } else {
          // A new full value keeps the identity of what did not change in the one shown (rows re-render less).
          const prev = sub.confirmed ?? sub.local;
          sub.confirmed = { value: prev ? reuseUnchanged(prev.value, m.value) : m.value };
          sub.ik = m.ik;
          this.dropLocal(sub);
        }
        sub.resumeBase = undefined;
        sub.resumeOffered = undefined;
        sub.awaitingReply = false;
        // `unchanged` over the value already confirmed (not promoted), with no error to clear: the snapshot is the same.
        const same = m.unchanged && !promoted && sub.error === null;
        // The shard answered for the socket's identity (`ik`, or its identity rows): the value is that identity's.
        sub.owner = tokenOwner(conn.as ?? null);
        sub.version = m.version;
        sub.epoch = conn.epoch;
        sub.authGen = conn.authGen!;
        sub.error = null;
        const http = sub.fromHttp;
        sub.fromHttp = false;
        // RUM: a resume answered `unchanged` carries no value, so it is no first value (and is not measured).
        if (m.unchanged) sub.rumAt = undefined;
        else this.rumFirst(conn, sub);
        if (!m.unchanged || promoted || http) this.persist([sub]);
        if (same) {
          const told = sub.same;
          sub.same = undefined;
          if (told) for (const l of told) l();
          return;
        }
        return this.recompute([sub]);
      }
      case "patch": {
        const changed: Sub[] = [];
        // While an `auth` over nobody has no answer, this is one side's or the other's: not stored. The `snap` that answers
        // it follows.
        const unsure = !!conn.next && !conn.as;
        for (const c of m.changes) {
          const sub = conn.qids.get(String(c.qid));
          if (!sub) continue;
          // (What is on the screen stays until the new source answers, and is kept up to date.)
          // (A diff after an error is from a value that this client never got: the whole one, again.)
          // (Nor is it known whose the first value after an error is while an `auth` has no answer: its `snap` was that error.)
          if (sub.error ? c.diff || c.vdiff || conn.next || this.foreign(conn) : !sub.confirmed && this.foreign(conn)) {
            this.subAgain(conn, sub);
            continue;
          }
          if (c.diff || c.vdiff) {
            // Applied to the confirmed value (optimistic layers are re-applied on top by recompute).
            let next: unknown;
            try {
              next = c.diff ? applyRowDiff(sub.confirmed?.value, c.diff) : applyValueDiff(sub.confirmed?.value, c.vdiff!);
            } catch (e) {
              // Our base is not the server's: resubscribe without resume for a full snapshot.
              this.report(new EmberError("rowdiff_mismatch", (e as Error).message), { shard: conn.shard });
              sub.epoch = null;
              this.subAgain(conn, sub);
              continue;
            }
            sub.confirmed = { value: next };
          } else sub.confirmed = { value: sub.confirmed ? reuseUnchanged(sub.confirmed.value, c.value) : c.value };
          this.dropLocal(sub);
          // A subscription that failed first and now has its first value (the shard patched it): its first_value.
          if (sub.error) this.rumFirst(conn, sub);
          sub.error = null;
          sub.awaitingReply = false;
          // Not always the last `snap`'s: that may have been the error of who signed in since.
          sub.owner = unsure ? undefined : tokenOwner(conn.as ?? null);
          changed.push(sub);
        }
        // Every confirmed value on this socket is current as of this version — except one whose `sub` the shard has
        // not answered yet (it may hold changes this patch does not carry).
        for (const sub of conn.qids.values()) if (sub.confirmed && !sub.awaitingReply && sub.version < m.version) sub.version = m.version;
        // A busy shard: waiting acks go before their outcomes could leave its ring unacknowledged (a dedup row each).
        if (conn.ackVersion !== undefined && m.version - conn.ackVersion >= ACK_VERSION_SPAN) this.flushAcks(conn);
        if (!unsure) this.persist(changed);
        // The confirmed values now include these mutations: drop their optimistic layers in the same recompute, so
        // the confirmed row and the optimistic row of one mutation are never shown together. Their mres follows.
        for (const mid of m.mids ?? []) {
          const p = this.pendingByMid.get(String(mid));
          if (p && p.record.shard === conn.shard) p.update = undefined;
        }
        return this.recompute(changed);
      }
      case "qres": {
        const q = conn.queries.get(String(m.qid));
        if (!q) return;
        conn.queries.delete(String(m.qid));
        if (m.ok) q.resolve(m.value);
        else {
          const err = errorFromWire(m.error, "Error");
          // The token ended on the way: asked once more over HTTP, which renews it first, and never as anyone else.
          if (err.code === "auth_expired") q.retry(err);
          else q.reject(err);
        }
        this.release(conn.shard);
        return;
      }
      case "mres": {
        const p = this.pendingByMid.get(String(m.mid));
        if (!p || p.record.shard !== conn.shard) return;
        // RUM "ack": one sample per mutation, from its final answer (an auth_expired that is resent keeps the mark; the
        // resend takes a new one).
        const ackSample = () => {
          const sentAt = this.rumMutAt.get(String(m.mid));
          if (sentAt === undefined) return;
          this.rumMutAt.delete(String(m.mid));
          this.rumRecord("ack", conn.shard, conn.colo, sentAt);
        };
        p.open!--;
        p.out = false;
        if (!m.ok && m.error.code === "auth_expired" && (!p.authRetried || conn.revokedRetry)) {
          this.refusedSince(conn, p.sentAuthSeq);
          // Refused before running (not deduped): re-auth, then resend once with the same mid. Refused while a revocation
          // is being retried (§5.1): it waits for that fresh `auth` (`reauth` joins it) and the refusal does not count,
          // so the backoff, not the one resend, bounds it.
          const revoked = !!conn.revokedRetry;
          if (!revoked) p.authRetried = true;
          (conn.first ??= new Set()).add(p);
          const again = () => {
            p.held = true;
            this.sendHeld(conn, p);
          };
          if (!revoked && conn.authSeq > p.sentAuthSeq) return again();
          void this.reauth(conn).then((r) => {
            if (this.pendingByMid.get(p.record.mid) !== p) return;
            if (r === "sent") again();
            else if (r === "failed") {
              ackSample();
              this.settle(conn, p, m);
            }
            // "gone": the next socket resends every pending mutation after `ready`
          });
          return;
        }
        ackSample();
        return this.settle(conn, p, m);
      }
      case "err": {
        const err = errorFromWire(m, "Error");
        const q = m.qid !== undefined ? conn.queries.get(String(m.qid)) : undefined;
        if (q) {
          // A one-shot query the server refused before running it (e.g. auth_expired): ask over HTTP instead.
          conn.queries.delete(String(m.qid));
          q.retry();
          this.release(conn.shard);
          return;
        }
        if (m.qid === undefined && m.code === "bad_frame" && !conn.query && conn.queries.size) {
          // A server without feature "query" refused a forced `q` (qid-less bad_frame): those go over HTTP.
          const queries = [...conn.queries.values()];
          conn.queries.clear();
          for (const x of queries) x.retry();
          this.release(conn.shard);
          return;
        }
        if (m.qid !== undefined) {
          const sub = conn.qids.get(String(m.qid));
          if (!sub) return;
          // A cached value is not shown next to a refusal (expired or revoked access, a failing query).
          if (!sub.confirmed && sub.local) this.forgetCached(sub);
          if (m.code === "auth_expired") {
            // The server dropped this `sub`: subscribe again once a fresh token is sent. Under another qid: a second refusal
            // of this one (a tab's subscription can be on the shared socket twice) says nothing of the next.
            conn.qids.delete(sub.qid);
            sub.qid = this.nextQid();
            this.refusedSince(conn, sub.sentAuthSeq);
            if (!conn.revokedRetry && sub.sentAuthSeq !== undefined && conn.authSeq > sub.sentAuthSeq) {
              // An `auth` already went after it (a renewal sent before this refusal came back): the frames run in
              // order, so the `sub` sent again now runs under that token (as a refused `mut` is resent).
              this.sendSub(conn, sub);
              return;
            }
            void this.reauth(conn).then((r) => {
              if (this.subs.get(sub.key) !== sub || conn.qids.has(sub.qid) || !conn.ready) return;
              if (r === "sent") this.sendSub(conn, sub);
              else if (r === "failed") {
                sub.error = err;
                // A later fresh token (refresh, sign-in) sends it again (`sendAuth`).
                (conn.authRefused ??= new Set()).add(sub);
                this.recompute([sub]);
              }
            });
            return;
          }
          // The server keeps a failing subscription registered and sends a `patch` once it succeeds again.
          sub.error = err;
          // (Answered: the next `snap` is not this `sub`'s, it is for who signed in since.)
          sub.awaitingReply = false;
          // The value that comes next may be a `patch`, which has no tag: not that of whom the one before was for, or this
          // one would be resumed from as theirs. Nobody's, so that the shard sends the whole value: without any, the store
          // keeps the tag it has for the query, and a shard refuses an empty one.
          sub.ik = "-";
          return this.recompute([sub]);
        }
        if (m.code === "unauthenticated" && conn.ready) return this.authRefusal(conn, m, err);
        if (m.code === "unauthenticated") {
          // Refused as revoked: a `hello` starts the socket over with a fresh token (instead of running signed out).
          if ((m.revoked === true || this.options.retryRefusedAuth) && this.restartRevoked(conn)) return;
          conn.offerEnded = m.offered === true;
          // About the token that was offered, and `hello` has a newer one: nothing is said of that. What comes next tells the rest.
          if (m.offered && conn.offered !== conn.lastToken) return;
          this.refusedOn(conn);
          // The shard refused the hello's token: this socket runs signed out. Values cached for that identity are not
          // shown (its access may have been revoked) and are forgotten.
          const refused = conn.as && jwtIdentity(conn.as);
          conn.as = null;
          if (refused) this.uncache(refused);
          for (const sub of this.shardSubs(conn.shard)) if (!sub.confirmed && sub.local?.source === "cache") this.forgetCached(sub);
        }
        if (m.code === "shard_refused") {
          // The app does not let this caller reach the shard. The socket ends, and is tried again later.
          const shut = (conn.shut = { token: (conn.offered === undefined ? conn.lastToken : conn.offered) ?? null, ended: conn.offerEnded === true || conn.tokenRefused === true, error: err, gen: conn.startGen ?? this.authGen });
          // (The source gave another while the socket was on its way.)
          if (this.reopens(conn)) return this.restart(conn, conn.attempt + 1);
          // (Else it is the source's before, and the one of now has not answered yet, which would have started the socket
          // over: `giveToken` goes on once it has.)
          if (shut.gen === this.authGen) this.keptOut(conn, shut);
        }
        if (typeof m.retryAfterMs === "number") conn.hold = { until: Date.now() + m.retryAfterMs, token: conn.offered };
        if (m.code === "bad_frame" && conn.ikRefusals) {
          conn.ikRefusals--; // a pipelined `resume.ik` refused by a server without "ident"; already resent
          return;
        }
        this.report(err, { shard: conn.shard });
        return;
      }
      case "authExpired":
        // About who was before.
        if (conn.fence !== undefined || conn.lastToken === null) return;
        if (doubt) {
          if (!doubt.said?.revoked) doubt.said = m;
          doubt.mark ??= this.marker(conn);
          return;
        }
        // `revoked` (#217 b4): a refresh may hand back a token from before the revocation: a fresh one, with backoff.
        if (m.revoked === true && this.retryRevoked(conn)) return;
        void this.reauth(conn);
        return;
      case "colo":
        // Feature "rum": the shard learned where it runs after `ready`.
        conn.colo = m.colo || undefined;
        return;
      default:
        return;
    }
  }

  /**
   * A frame sent after the `auth` numbered `seq` was refused as expired. If that is the last one, its token is the one
   * that the shard said was revoked (`doubt`).
   */
  private refusedSince(conn: Conn, seq: number | undefined): void {
    const said = conn.doubt?.said;
    if (!said?.revoked || seq !== conn.authSeq) return;
    conn.doubt = undefined;
    this.onMessage(conn, said);
  }

  /** RUM: a start mark (undefined when this session does not measure). */
  private rumMark(): number | undefined {
    if (!this.rumWanted) return undefined;
    return typeof performance !== "undefined" ? performance.now() : Date.now();
  }

  /** RUM: one sample since `start`, kept until the collector is loaded. */
  private rumRecord(m: RumMetric, shard: string, colo: string | undefined, start: number): void {
    if (!this.rumWanted) return;
    const ms = (typeof performance !== "undefined" ? performance.now() : Date.now()) - start;
    if (this.rum) this.rum.record(m, shard, colo, ms);
    else if (this.rumEarly && this.rumEarly.length < 64) this.rumEarly.push({ m, shard, colo, ms });
  }

  /** RUM: a subscription's first value from the server (socket `snap`, or its HTTP-first fetch). */
  private rumFirst(conn: Conn | undefined, sub: Sub): void {
    if (sub.rumAt === undefined) return;
    this.rumRecord("first_value", sub.shard, conn?.colo ?? this.conns.get(sub.shard)?.colo, sub.rumAt);
    sub.rumAt = undefined;
  }

  private onReady(conn: Conn, m: Extract<ServerMessage, { t: "ready" }>): void {
    // What was queued before `ready` goes out as pipelined (so the fallback below accounts for it).
    if (conn.out) this.flushOut(conn);
    // RUM: the shard's colo (feature "rum"), and how long this socket took to be ready.
    // A new socket never inherits the previous one's colo: unknown until its own `ready`/`colo` says (the shard caches
    // its probe, so a reconnect to the same shard normally brings it in `ready`).
    conn.colo = m.colo || undefined;
    if (conn.rumOpenAt !== undefined) this.rumRecord("connect", conn.shard, conn.colo, conn.rumOpenAt);
    conn.rumOpenAt = undefined;
    conn.ready = true;
    if (!conn.slowed) conn.attempt = 0;
    else {
      // After a 1013 close (catalog §5): the backoff is kept until a final `mres` of this shard, or this socket stays
      // open STEADY_MS.
      const ws = conn.ws;
      conn.steadyTimer = setTimeout(() => {
        conn.steadyTimer = null;
        if (conn.ws === ws) this.unslow(conn);
      }, STEADY_MS);
    }
    conn.quickRetry = false;
    conn.epoch = m.epoch;
    conn.ident = m.features?.includes("ident") === true;
    conn.query = m.features?.includes("query") === true;
    conn.ack = m.features?.includes("ack") === true;
    conn.batch = m.features?.includes("batch") === true;
    conn.ephemeral = m.features?.includes("ephemeral") === true;
    conn.serverBatch = conn.batch;
    // The deployment's runtime (every shard's): whether `httpFirst` batches its fetches from now on.
    this.queryBatch = m.features?.includes("qbatch") === true;
    const piped = conn.batchPipelined;
    conn.batchPipelined = undefined;
    let refused = 0;
    // Unsubs of refused arrays whose sub the server did take (it went alone): they go again, before anything else.
    const unsubs: string[] = [];
    if (!conn.batch && piped) {
      // Array frames sent before `ready` to a server without "batch": each was refused whole (one qid-less
      // `bad_frame`). Their subs go again below, one frame each.
      for (const qid of piped.qids) conn.qids.delete(qid);
      for (const qid of piped.unsubs) if (!piped.qids.has(qid) && !conn.qids.has(qid)) unsubs.push(qid);
      refused += piped.arrays;
    }
    if (!conn.ident && conn.ikPipelined) {
      // Refused by a server without "ident" (unknown field): resend those below, without the tag. One that rode in a
      // refused array frame was counted with it.
      for (const qid of conn.ikPipelined) {
        if (!conn.batch && piped?.qids.has(qid)) continue;
        conn.qids.delete(qid);
        refused++;
      }
    }
    conn.ikRefusals = (conn.ikRefusals ?? 0) + refused;
    conn.ikPipelined = undefined;
    // Acks a previous socket could not send: this one takes them if it runs as the same identity (the shard finds
    // outcomes by identity and clientId); they ride with what goes out next. Others can never be sent.
    if (conn.acks?.length && conn.ackGen !== conn.gen) {
      if (conn.ack && conn.ackAuth !== undefined && conn.ackAuth !== -1 && conn.ackAuth === conn.authGen) {
        conn.ackGen = conn.gen;
        this.armAckTimer(conn);
      } else this.dropAcks(conn);
    }
    conn.state = "open";
    this.everOpen = true;
    for (const qid of unsubs) this.send(conn, { t: "unsub", qid });
    if (!conn.tokenRefused) {
      conn.bad = undefined;
      this.accepted(conn.lastToken);
    }
    // The token may have moved while `hello` was on its way: the socket goes on as who that says before anything else is
    // sent. Refused, with another token here since: it starts over. (No mutation is on this socket yet: all wait.)
    conn.first = conn.past = conn.looking = undefined;
    for (const p of this.pending) if (p.record.shard === conn.shard) (p.held = true), (p.out = false);
    this.giveTo(conn, false);
    this.authMoved();
    if (!conn.ready) return;
    // The socket is ready before their HTTP answers: it sends the snapshots (below), the fetches stop.
    if (conn.httpFirstWaiting?.size) for (const sub of [...conn.httpFirstWaiting]) this.cancelHttpFirst(undefined, sub);
    conn.httpFirstWaiting = undefined;
    conn.httpFirstDone = undefined;
    // Pipelined subscriptions already went out with hello.
    for (const sub of this.shardSubs(conn.shard)) if (!conn.qids.has(sub.qid) && !sub.localPending && !sub.httpFirst) this.sendSub(conn, sub);
    this.sendHeld(conn);
    // Channels join (again) on this socket.
    this.chans.onReady(conn.shard);
    this.armPing(conn);
    this.emitState();
    if (!this.needed(conn)) this.release(conn.shard);
  }

  /** Ends the backoff kept after a 1013 close (a final `mres` of this shard, or a socket open STEADY_MS). */
  private unslow(conn: Conn): void {
    if (!conn.slowed) return;
    conn.slowed = false;
    conn.attempt = 0;
    if (conn.steadyTimer) clearTimeout(conn.steadyTimer);
    conn.steadyTimer = null;
  }

  /** The mutation's final answer: remove it, roll back or keep its effects, settle the caller. */
  private settle(conn: Conn, p: Pending, m: Extract<ServerMessage, { t: "mres" }>): void {
    if (this.pendingByMid.get(p.record.mid) !== p) return;
    this.unslow(conn);
    this.pendingByMid.delete(p.record.mid);
    this.rumMutAt.delete(p.record.mid);
    const i = this.pending.indexOf(p);
    if (i >= 0) this.pending.splice(i, 1);
    // Removing it from storage prevents a new send. An unanswered attempt can still arrive on the old socket
    // after this ack would free its ring slot (#1210). A restored call might also be sent by another tab.
    const outstanding = mayHaveRun(p);
    const ackGen = conn.ack && !outstanding ? conn.gen : undefined;
    const ackAuth = conn.authGen ?? -1;
    if (ackGen !== undefined) conn.acking = (conn.acking ?? 0) + 1;
    void Promise.resolve()
      .then(() => this.storage.remove(p.record.mid))
      .then(
        () => ackGen !== undefined && this.queueAck(conn, ackGen, ackAuth, m.mid, m.ok ? m.version : undefined),
        () => undefined,
      )
      .finally(() => {
        if (ackGen === undefined) return;
        conn.acking = Math.max(0, (conn.acking ?? 1) - 1);
        if (!conn.acking) this.release(conn.shard);
      });
    // Usually already dropped by the patch listing this mid; a rejected (or patch-less) mutation drops it here.
    if (p.update) this.recompute();
    if (m.ok) {
      // Plugins: what `result` makes of it (a promise).
      const v = this.out("mutation", p.record.fn, conn.shard, m.value);
      if (isThen(v)) v.then(p.resolve, (e: unknown) => p.reject(plugErr(e)));
      else p.resolve(v);
    }
    // (Of a send before, whose answer never came, such a refusal says nothing: that one may have run. And the shard that
    // finds a `PartialWrite` may have saved this very call, as over HTTP.)
    else p.reject(errorFromWire(m.error, "Error", m.error.kind !== "app" && (m.error.code === "PartialWrite" || (outstanding && BEFORE_MID.test(m.error.code))) ? "unknown" : "rejected"), true);
    if (conn.first?.delete(p)) this.sendHeld(conn, p);
    this.emitState();
    this.release(conn.shard);
  }

  /**
   * Acks are coalesced per shard: they go out together `ACK_DELAY_MS` after the first, with any other frame (feature
   * "batch", `flushOut`), at `ACK_MAX` waiting, once the shard's version moved `ACK_VERSION_SPAN` past them, and
   * before the socket closes (idle, `close()`, page hide). `gen`/`auth`: the socket that received the `mres` and the
   * identity it ran as. One that dropped meanwhile leaves them for the next socket of that identity (`onReady`).
   */
  private queueAck(conn: Conn, gen: number, auth: number, mid: Id, version?: number): void {
    if (this.closed) return;
    // The socket changed since the `mres`, but the current one runs as the same identity: it can send this ack.
    const g = gen !== conn.gen && auth !== -1 && auth === conn.authGen && conn.ready ? conn.gen : gen;
    // Waiting acks of the same known identity (another socket that dropped before sending them): one lot, carried
    // together to the next socket of that identity (`onReady`).
    const sameIdentity = !!conn.acks?.length && auth !== -1 && conn.ackAuth === auth;
    if (conn.acks?.length && !sameIdentity && (conn.ackGen !== g || conn.ackAuth !== auth)) {
      // Waiting acks of another socket or identity: they go now if they can, else never.
      this.flushAcks(conn);
      this.dropAcks(conn);
    }
    if (!sameIdentity || g === conn.gen) conn.ackGen = g;
    conn.ackAuth = auth;
    (conn.acks ??= []).push(mid);
    if (conn.acks.length > ACK_KEEP_MAX) conn.acks.splice(0, conn.acks.length - ACK_KEEP_MAX);
    if (version !== undefined && (conn.ackVersion === undefined || version < conn.ackVersion)) conn.ackVersion = version;
    // No socket that can take them now: they wait for the next one (`onReady`).
    if (!this.ackable(conn)) return;
    if (conn.acks.length >= ACK_MAX) return this.flushAcks(conn);
    this.armAckTimer(conn);
  }

  /**
   * The waiting acks can go out on the current socket: ready with "ack", theirs (or carried to it), and still running
   * as the identity their mutations ran as (unknown, -1: sent anyway; under another identity the shard ignores them).
   */
  private ackable(conn: Conn): boolean {
    return conn.ready && conn.ack === true && conn.ackGen === conn.gen && (conn.ackAuth === conn.authGen || conn.ackAuth === -1);
  }

  private dropAcks(conn: Conn): void {
    conn.acks = [];
    conn.ackVersion = undefined;
    if (conn.ackTimer) clearTimeout(conn.ackTimer);
    conn.ackTimer = null;
  }

  private armAckTimer(conn: Conn): void {
    if (conn.ackTimer || !conn.acks?.length) return;
    const gen = conn.gen;
    conn.ackTimer = setTimeout(() => {
      conn.ackTimer = null;
      if (conn.gen === gen) this.flushAcks(conn);
    }, ACK_DELAY_MS);
  }

  /** The waiting acks as `ack` messages (256 mids each), taken off the socket. */
  private takeAcks(conn: Conn): Array<Extract<ClientMessage, { t: "ack" }>> {
    const mids = conn.acks ?? [];
    this.dropAcks(conn);
    const out: Array<Extract<ClientMessage, { t: "ack" }>> = [];
    for (let i = 0; i < mids.length; i += 256) out.push({ t: "ack", mids: mids.slice(i, i + 256) });
    return out;
  }

  /**
   * Send the waiting acks now (in this turn's frame when batching). With no socket that can take them they stay for
   * the next one (`onReady`); a ready socket that cannot (another identity, no "ack") means they never will.
   */
  private flushAcks(conn: Conn): void {
    if (!conn.acks?.length) return;
    if (!this.ackable(conn)) {
      if (conn.ready || conn.ackAuth !== this.authGen || conn.ackAuth === -1) this.dropAcks(conn);
      return;
    }
    const version = conn.ackVersion;
    for (const m of this.takeAcks(conn)) this.sendEncoded(conn, stringify(m), undefined, undefined, { mids: m.mids, version });
  }

  /** The app is going away (page hide, background): what is waiting goes out now. */
  private flushAllAcks(): void {
    for (const conn of this.conns.values()) {
      this.flushAcks(conn);
      if (conn.out) this.flushOut(conn);
    }
  }

  private report(e: EmberError, info: { shard?: string }): void {
    if (this.options.onError) this.options.onError(e, info);
  }
}

/** Mutation ids are strings; the server echoes them back as given. */
export type MutationId = Id;

function index<K>(map: Map<K, Set<Sub>>, k: K, s: Sub): void {
  const set = map.get(k);
  if (set) set.add(s);
  else map.set(k, new Set([s]));
}

function unindex<K>(map: Map<K, Set<Sub>>, k: K, s: Sub): void {
  const set = map.get(k);
  if (!set?.delete(s)) return;
  if (!set.size) map.delete(k);
}

function sameIdentity(a: LocalIdentity, b: LocalIdentity): boolean {
  return a.subject === b.subject && (a.issuer ?? null) === (b.issuer ?? null);
}

function minVersion(a: number | undefined, b: number | undefined): number | undefined {
  return a === undefined ? b : b === undefined ? a : Math.min(a, b);
}
