/**
 * Ready-made STH gossip between clients (docs/design/e2ee.md §10, #195) over the Shard's `ephemeral` channels: a
 * complement to the witness, never a replacement. Two members of an app that were shown two views of one log (a server
 * equivocating to some clients only) find out when they compare what they hold.
 *
 * - Server: `defineApp({ channels: { "e2ee-kt:*": ktGossipChannel() } })`: signed-in members only (or your own
 *   `authorize`), the channel's parameter a log id (`e2ee-kt:org:<orgId>`, `e2ee-kt:users`), payloads a string of at
 *   most `maxPayloadBytes` (default 8 KiB: a classic STH with its cosignature, ~0.7 KB; a `pq-hybrid` STH is ~11 KB,
 *   ~22 KB with its cosignature: set the same 24 KiB on both sides).
 *   Nothing is stored: no row, no version.
 * - Client: `createKtGossip(client, { logId, getSth, getConsistency, onSplitView })` joins `e2ee-kt:<logId>`,
 *   announces the latest STH this client verified (`getSth`, with the witness's cosignature when it has one) once when
 *   created and on each `announce()` (call it after each head the client accepts), at most once per
 *   `minBroadcastIntervalMs` (one the channel refuses, not joined yet, is tried again shortly, never counted as sent),
 *   and checks every peer's (each proof waited for at most `proofTimeoutMs`): signed by its log key (`decodeGossip`), then the same
 *   key, the same statement at the same size, a consistency proof across sizes (`getConsistency`, the log's
 *   `kt.consistency`), `compareGossip`. A conflict is `onSplitView(KtSplitViewDetected, theirs)`: alert the user, as
 *   for the witness. A peer ahead is `onNewerSth` (verify again). A peer's message never changes what this client
 *   trusts: a malformed or unsigned one is dropped, and a proof the server would not give decides nothing.
 */
import { v } from "@freecorps/ember-values";
import type { ChannelDefinition } from "@freecorps/ember-server";
import { invalidInput, isOwnErrorCode, ktSplitView } from "../errors.ts";
import { isKtLogIdShape } from "./core.ts";
import { isSignedSth, sameKey, type SignedSth, type WitnessCosig } from "./sth.ts";
import { compareGossip, decodeGossipCosigned, encodeGossip, KT_GOSSIP_CHANNEL } from "./witness.ts";

/** The default payload cap of the gossip channel (8 KiB). */
export const KT_GOSSIP_MAX_PAYLOAD = 8 * 1024;
/** The default interval between two announcements of one client (30 s). */
export const KT_GOSSIP_INTERVAL_MS = 30_000;

/** The gossip channel of a log: `e2ee-kt:<logId>`. */
export const ktGossipChannelName = (logId: string): string => `${KT_GOSSIP_CHANNEL}:${logId}`;

/**
 * The channel definition, for `defineApp({ channels: { "e2ee-kt:*": ktGossipChannel() } })`. `authorize` replaces the
 * default (a signed-in user: `identity !== null`); the parameter must be a log id in every case.
 */
export function ktGossipChannel(o: { authorize?: ChannelDefinition["authorize"]; maxPayloadBytes?: number } = {}): ChannelDefinition {
  const max = o.maxPayloadBytes ?? KT_GOSSIP_MAX_PAYLOAD;
  if (!Number.isSafeInteger(max) || max < 512 || max > 64 * 1024) throw invalidInput("witness", "range");
  return {
    authorize: (identity, channel) => isKtLogIdShape(channel.param) && (o.authorize ? o.authorize(identity, channel) === true : identity !== null),
    payload: v.string().max(max),
  };
}

/** What gossip needs of an ephemeral channel (an `EmberClient` channel is one). */
export interface KtGossipChannelLike {
  publish(data: unknown): boolean;
  subscribe(listener: (message: { readonly data: unknown; readonly from: string; readonly user: string | null }) => void): () => void;
  self?(): string | null;
  leave(): void;
}
/** Opens the channel: `EmberClient` fits (`client.channel(name, { shard })`). */
export interface KtGossipTransport {
  channel(name: string, options: { shard?: string }): KtGossipChannelLike;
}

/** What `getSth` answers: the STH this client verified last (with the witness's cosignature), or nothing yet. */
export type KtGossipHead = SignedSth | { sth: SignedSth; cosig?: WitnessCosig | null } | null;

export type KtGossipOptions = {
  logId: string;
  /** The shard the channel lives in (default: the client's). */
  shard?: string;
  /** The latest STH this client accepted for the log (its log pin), with the witness's cosignature when it has one. */
  getSth: () => KtGossipHead | Promise<KtGossipHead>;
  /** A consistency proof between two sizes of the log (the log's `kt.consistency`). */
  getConsistency: (from: number, to: number) => Promise<readonly Uint8Array[]>;
  /** A peer holds another view of the log: `error` is `KtSplitViewDetected` (alert the user). */
  onSplitView: (error: Error, theirs: SignedSth) => void;
  /** A peer holds a newer head, consistent with this client's: verify again (the witness, the proofs). */
  onNewerSth?: (theirs: SignedSth, cosig: WitnessCosig | null) => void;
  /** At most one announcement per interval (default `KT_GOSSIP_INTERVAL_MS`): a later one is sent at its end. */
  minBroadcastIntervalMs?: number;
  /** The channel's payload cap (default `KT_GOSSIP_MAX_PAYLOAD`): a cosignature that does not fit is left out. */
  maxPayloadBytes?: number;
  /**
   * How long one peer's consistency proof is waited for (default 10 s): past it, nothing is decided from that message
   * (as for a refused proof) and the next messages are checked.
   */
  proofTimeoutMs?: number;
};

export type KtGossip = {
  /** Announces the current STH now, or at the end of the interval (throttled). */
  announce(): Promise<void>;
  /** Resolves once every message received so far has been checked (tests, shutdown). */
  settled(): Promise<void>;
  /** Leaves the channel; nothing is sent or checked after. */
  stop(): void;
};

const headOf = (h: KtGossipHead): { sth: SignedSth; cosig: WitnessCosig | null } | null => {
  if (h === null || h === undefined) return null;
  if (isSignedSth(h)) return { sth: h, cosig: null };
  const x = h as { sth: SignedSth; cosig?: WitnessCosig | null };
  return isSignedSth(x.sth) ? { sth: x.sth, cosig: x.cosig ?? null } : null;
};

/** Joins the log's gossip channel (see the module comment). */
export function createKtGossip(channels: KtGossipTransport, o: KtGossipOptions): KtGossip {
  if (!isKtLogIdShape(o.logId) || typeof o.getSth !== "function" || typeof o.getConsistency !== "function" || typeof o.onSplitView !== "function") throw invalidInput("witness", "format");
  const interval = o.minBroadcastIntervalMs ?? KT_GOSSIP_INTERVAL_MS;
  const max = o.maxPayloadBytes ?? KT_GOSSIP_MAX_PAYLOAD;
  const proofTimeout = o.proofTimeoutMs ?? 10_000;
  if (!Number.isSafeInteger(interval) || interval < 0 || !Number.isSafeInteger(max) || max < 1 || !Number.isSafeInteger(proofTimeout) || proofTimeout < 1) throw invalidInput("witness", "range");
  const ch = channels.channel(ktGossipChannelName(o.logId), o.shard !== undefined ? { shard: o.shard } : {});
  let stopped = false;
  let lastSent = -Infinity;
  let timer: ReturnType<typeof setTimeout> | null = null;
  // A publish the channel refused (not joined yet): retried after this long, doubling up to 30 s.
  let retryMs = 500;
  // Messages are checked one at a time, in arrival order (a check awaits the client's head and the log's proof).
  let queue: Promise<void> = Promise.resolve();

  async function send(): Promise<void> {
    if (stopped) return;
    const head = headOf(await o.getSth());
    // `stop()` may have run while `getSth()` was pending: nothing is published after it.
    if (stopped || !head || head.sth.logId !== o.logId) return;
    let payload = encodeGossip(head.sth, head.cosig);
    if (payload.length > max) payload = encodeGossip(head.sth);
    if (payload.length > max) return;
    // Refused (the channel has not joined yet): not delivered, so not counted (`lastSent`); tried again shortly.
    if (ch.publish(payload) === false) {
      if (!timer)
        timer = setTimeout(() => {
          timer = null;
          void announce().catch(() => undefined);
        }, retryMs);
      retryMs = Math.min(retryMs * 2, 30_000);
      return;
    }
    retryMs = 500;
    lastSent = Date.now();
  }
  // One send at a time: `lastSent` moves only once `getSth()` answered, so a concurrent `announce()` would pass the
  // throttle too. Those asked meanwhile share ONE follow-up after it (throttled as any other), and resolve with it.
  let inflight: Promise<void> | null = null;
  let again: Promise<void> | null = null;
  function broadcast(): Promise<void> {
    if (inflight) {
      const next = () => {
        again = null;
        return announce();
      };
      return (again ??= inflight.then(next, next));
    }
    const p: Promise<void> = send().finally(() => {
      if (inflight === p) inflight = null;
    });
    inflight = p;
    return p;
  }
  async function announce(): Promise<void> {
    if (stopped) return;
    const wait = lastSent + interval - Date.now();
    if (inflight || wait <= 0) return broadcast();
    // Throttled: one trailing announcement at the end of the interval.
    if (!timer)
      timer = setTimeout(() => {
        timer = null;
        // Through `announce()`: a send that went out meanwhile moved `lastSent`, and the interval is checked again.
        void announce().catch(() => undefined);
      }, wait);
  }
  async function check(data: unknown): Promise<void> {
    if (stopped || typeof data !== "string" || data.length > max) return;
    const theirs = decodeGossipCosigned(data);
    if (!theirs || theirs.sth.logId !== o.logId) return;
    const mine = headOf(await o.getSth());
    // Every await may have outlived `stop()`: no callback runs after it.
    if (stopped) return;
    if (!mine) {
      o.onNewerSth?.(theirs.sth, theirs.cosig);
      return;
    }
    // Another log key is a split view on its own, before any proof is asked: a server that refuses the proof cannot
    // hide it.
    if (mine.sth.logId === theirs.sth.logId && !sameKey(mine.sth.logKey, theirs.sth.logKey)) {
      o.onSplitView(ktSplitView("log-key"), theirs.sth);
      return;
    }
    let proof: readonly Uint8Array[] | undefined;
    if (mine.sth.treeSize !== theirs.sth.treeSize) {
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        // Bounded: a proof that never comes never holds back the messages behind this one.
        proof = await Promise.race([
          o.getConsistency(Math.min(mine.sth.treeSize, theirs.sth.treeSize), Math.max(mine.sth.treeSize, theirs.sth.treeSize)),
          new Promise<never>((_, no) => (deadline = setTimeout(() => no(new Error("timeout")), proofTimeout))),
        ]);
      } catch {
        // No proof served (same key), or not in time: nothing can be decided (and nothing is trusted) from this message.
        return;
      } finally {
        clearTimeout(deadline);
      }
      if (stopped) return;
    }
    try {
      const r = compareGossip(mine.sth, theirs.sth, proof);
      if (r === "theirs-newer") o.onNewerSth?.(theirs.sth, theirs.cosig);
    } catch (x) {
      if (isOwnErrorCode(x, "KtSplitViewDetected")) o.onSplitView(x as Error, theirs.sth);
    }
  }
  const unsubscribe = ch.subscribe((m) => {
    if (stopped || (ch.self && m.from === ch.self())) return;
    queue = queue.then(() => check(m.data)).catch(() => undefined);
  });
  void announce().catch(() => undefined);
  return {
    announce,
    settled: () => queue,
    stop() {
      if (stopped) return;
      stopped = true;
      if (timer) clearTimeout(timer);
      unsubscribe();
      ch.leave();
    },
  };
}
