// `@freecorps/ember-presence/e2ee`: presence, typing and cursors end to end encrypted (docs/design/e2ee.md §9.2
// `presence`, PR 8). The shard relays ciphertext it cannot read; `Presence` works unchanged on top.
//
//   // ember/ember.config.ts: the shard checks only the envelope's shape (it never sees a cursor or a name)
//   defineApp({ channels: { "room:*": encryptedChannel({ authorize: (identity) => identity !== null }) } });
//   // client: the room key is the room's Scope Key from the E2EE keyring (`@freecorps/ember-e2ee`), by epoch
//   const source = encryptedChannels(client, { user: session.userId, key: (room, epoch) => keyring.roomKey(room, epoch) });
//   const presence = new Presence(source, "room:42", { state: { name: "Ana" } });
//
// Each payload and each member state is AES-256-GCM under `HKDF-SHA256(roomKey, salt = "ember-presence:v1", info =
// channel name)` with a fresh random 96-bit IV, AAD = `"ember-presence:v1" ‖ 0x00 ‖ kind ‖ 0x00 ‖ channel name ‖ 0x00 ‖
// epoch ‖ 0x00 ‖ sender` (kind: `msg` or `state`; sender: `u:<user id>`, or `-` for an anonymous member): a ciphertext
// moved to another room, kind, epoch or SENDER does not open. The sender is the user id this client knows from its own
// session (`user`), never what the shard reports; a receiver checks it against the member the shard says sent it
// (`m.user`), so the shard cannot show Ana's state or cursor as Bia's. Only the room's current epoch opens (plus the
// previous one for `epochGraceMs` after this client sees the epoch move): a member removed at a rotation, who keeps
// the old key, cannot speak in the room. On the wire: `{ c: "<epoch>.<base64url(iv ‖ ct)>" }`. A message that does not
// open (another key, epoch or sender, tampered) is dropped.
//
// What the shard still sees: who is in which room and when (the channel name, the members' identities from their
// tokens), the size and timing of each message (a cursor move is a small message; pad your state if its length
// matters). It can drop, delay or replay a message of the same sender within the same room and epoch (ephemeral data:
// a replayed cursor is a stale position), and attribute it to another connection of that same user; on its own it
// cannot read, forge or re-attribute one to another user. That holds against the shard ALONE: the room key is shared
// (AES-GCM, no signature), so a member who holds it can seal a message with another member as the sender in the AAD,
// and a shard colluding with that member can deliver it as that other member's. Sign payloads yourself if a member's
// word must be bound to them. WebCrypto only (browsers, Workers, React Native with a polyfill).

import { decodeJson, encodeJson, v } from "@freecorps/ember-values";
import type { ChannelDefinition, ChannelRequest, Identity } from "@freecorps/ember-server";
import type { Channel, ChannelMember, ChannelMessage, ChannelOptions } from "@freecorps/ember-client";
import type { ChannelSource } from "./presence.ts";
import { lastWordOf, takesLastWord } from "./last-word.ts";
import { sendable } from "./sendable.ts";

const LABEL = "ember-presence:v1";
const enc = new TextEncoder();
const dec = new TextDecoder();
/** Characters of a ciphertext payload / state (a state goes in the 512-character member state). */
export const ENCRYPTED_PAYLOAD_MAX = 8192;
export const ENCRYPTED_STATE_MAX = 500;

type Sealed = { c: string };
const sealedV = (max: number) => v.object({ c: v.string().max(max) });

/**
 * The channel definition of an encrypted room: payload and state are `{ c }` ciphertexts. The state is optional: a
 * member joins without one (the client sends its sealed state once it is sealed, a `join` again).
 */
export function encryptedChannel(o: { authorize: (identity: Identity | null, channel: ChannelRequest) => boolean }): ChannelDefinition {
  return { authorize: o.authorize, payload: sealedV(ENCRYPTED_PAYLOAD_MAX), state: v.optional(sealedV(ENCRYPTED_STATE_MAX)) } as ChannelDefinition;
}

/** The room key for `epoch` (the current one when `epoch` is undefined), or null when this client has none. */
export type RoomKeys = (room: string, epoch?: number) => { epoch: number; key: Uint8Array } | null | Promise<{ epoch: number; key: Uint8Array } | null>;

export interface EncryptedChannelsOptions {
  key: RoomKeys;
  /**
   * This client's user id as its own session knows it (the `sub` of its token; null when anonymous), bound into every
   * ciphertext it seals. Never take it from the shard (`members()`/`self()`): the shard would then pick the identity.
   */
  user: string | null;
  /** How long the previous epoch still opens after this client sees the room's epoch move (default 30 s; 0: never). */
  epochGraceMs?: number;
  /** A message or state that did not open (another key, tampered, malformed). Default: ignored. */
  onDropped?: (room: string, kind: "msg" | "state") => void;
}

const b64url = (b: Uint8Array): string => {
  let s = "";
  for (let i = 0; i < b.length; i++) s += String.fromCharCode(b[i]!);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
};
const fromB64url = (s: string): Uint8Array<ArrayBuffer> => {
  const bin = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (s.length % 4)) % 4));
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
};

const who = (user: string | null) => (user === null ? "-" : `u:${user}`);
const aad = (kind: "msg" | "state", room: string, epoch: number, sender: string | null) => enc.encode(`${LABEL}\0${kind}\0${room}\0${epoch}\0${who(sender)}`);

const DEFAULT_EPOCH_GRACE_MS = 30_000;
/** How long `leave()` waits for queued seals before the raw channel leaves anyway. */
const LEAVE_FLUSH_MS = 2_000;
/** Per room: the current epoch this client last saw and when it moved (`-Infinity`: seen at start, no grace). */
type Epochs = Map<string, { epoch: number; movedAt: number }>;
function noteCurrent(epochs: Epochs, room: string, epoch: number): void {
  const e = epochs.get(room);
  if (!e) epochs.set(room, { epoch, movedAt: Number.NEGATIVE_INFINITY });
  else if (epoch > e.epoch) epochs.set(room, { epoch, movedAt: Date.now() });
}
/** Only the current epoch, or the previous one inside the grace window. */
function acceptable(epochs: Epochs, room: string, epoch: number, graceMs: number): boolean {
  const e = epochs.get(room);
  if (!e) return false;
  return epoch === e.epoch || (epoch === e.epoch - 1 && Date.now() - e.movedAt < graceMs);
}

/** The AES key of a room (cached per key bytes and room). */
const keys = new WeakMap<Uint8Array, Map<string, Promise<CryptoKey>>>();
function roomKey(raw: Uint8Array, room: string): Promise<CryptoKey> {
  let m = keys.get(raw);
  if (!m) keys.set(raw, (m = new Map()));
  let k = m.get(room);
  if (!k) {
    if (raw.length !== 32) throw new Error("presence e2ee: a room key is 32 bytes");
    const subtle = globalThis.crypto.subtle;
    k = subtle
      .importKey("raw", new Uint8Array(raw), "HKDF", false, ["deriveKey"])
      .then((ikm) => subtle.deriveKey({ name: "HKDF", hash: "SHA-256", salt: enc.encode(LABEL), info: enc.encode(room) }, ikm, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]));
    m.set(room, k);
  }
  return k;
}

async function seal(o: EncryptedChannelsOptions, epochs: Epochs, room: string, kind: "msg" | "state", value: unknown): Promise<Sealed & { epoch: number }> {
  const k = await o.key(room);
  if (!k) throw new Error("presence e2ee: no room key");
  noteCurrent(epochs, room, k.epoch);
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(kind, room, k.epoch, o.user) }, await roomKey(k.key, room), enc.encode(encodeJson(value))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return { c: `${k.epoch}.${b64url(out)}`, epoch: k.epoch };
}

/** The value of a payload sealed by `sender` (who the shard says sent it), or undefined when it does not open. */
async function open(o: EncryptedChannelsOptions, epochs: Epochs, room: string, kind: "msg" | "state", x: unknown, sender: string | null): Promise<{ value: unknown; epoch: number } | undefined> {
  try {
    const c = (x as Partial<Sealed> | null)?.c;
    const m = typeof c === "string" ? /^(\d{1,15})\.([A-Za-z0-9_-]+)$/.exec(c) : null;
    if (!m || (sender !== null && typeof sender !== "string")) return undefined;
    const epoch = Number(m[1]);
    const cur = await o.key(room);
    if (cur) noteCurrent(epochs, room, cur.epoch);
    if (!acceptable(epochs, room, epoch, o.epochGraceMs ?? DEFAULT_EPOCH_GRACE_MS)) return undefined;
    const k = await o.key(room, epoch);
    if (!k || k.epoch !== epoch) return undefined;
    const bytes = fromB64url(m[2]!);
    if (bytes.length < 28) return undefined;
    const plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad(kind, room, epoch, sender) }, await roomKey(k.key, room), bytes.subarray(12));
    return { value: decodeJson(dec.decode(plain)), epoch };
  } catch {
    return undefined;
  }
}

/**
 * A `ChannelSource` (what `Presence` takes) whose channels encrypt every payload and member state. Publishing stays
 * synchronous (`true` while joined): the message is sealed and sent in order right after. Members whose state has not
 * been opened yet (or does not open) are listed with `state: undefined`.
 */
export function encryptedChannels(client: ChannelSource, o: EncryptedChannelsOptions): ChannelSource {
  if (o.user !== null && (typeof o.user !== "string" || o.user === "")) throw new Error("presence e2ee: `user` is this client's user id (or null when anonymous)");
  const epochs: Epochs = new Map();
  return {
    channel<T = unknown, S = unknown>(name: string, opts: ChannelOptions<S> = {}): Channel<T, S> {
      sendable(opts.state, "state");
      const raw = client.channel<Sealed, Sealed>(name, { ...(opts.shard !== undefined ? { shard: opts.shard } : {}) });
      const giveWord = lastWordOf<Sealed>(raw);
      let queue: Promise<unknown> = Promise.resolve();
      const changeListeners = new Set<() => void>();
      // Opened member states by (sender, ciphertext): the value, "pending" while it opens, "failed" when it did not
      // (retried once the room's epoch moves: it may be a newer epoch this client did not have yet). Pruned to what the
      // members hold now (N4).
      const states = new Map<string, { value: S; epoch: number } | "pending" | "failed">();
      const stateKey = (user: string | null, c: string) => `${who(user)}\0${c}`;
      const grace = o.epochGraceMs ?? DEFAULT_EPOCH_GRACE_MS;
      let lastState: { value: S } | undefined;
      /** The epoch this client's published state is sealed under (-1: none published yet). */
      let sealedEpoch = -1;
      /** State seals queued and not done yet (a reseal waits for them: never two at once). */
      let sealing = 0;
      /** The last word (`last-word.ts`), the epoch that the channel has it under, and its seals under way: as the state's. */
      let word: { value: T } | undefined;
      let wordEpoch = -1;
      let wording = 0;
      let seenEpoch = -1;
      let graceTimer: ReturnType<typeof setTimeout> | undefined;
      let left = false;
      let snapRaw: readonly ChannelMember<Sealed>[] | null = null;
      let snapVersion = -1;
      let version = 0;
      let snap: readonly ChannelMember<S>[] = [];
      const fire = () => {
        for (const l of [...changeListeners]) {
          try {
            l();
          } catch {
            /* the listener's own problem */
          }
        }
      };
      /** Seals and publishes `state`; `sealedEpoch` moves only once it was published (a failure stays retryable). */
      const pushState = (state: S) => {
        sealing++;
        queue = queue
          .then(async () => {
            const sealed = await seal(o, epochs, name, "state", state);
            raw.setState({ c: sealed.c });
            sealedEpoch = sealed.epoch;
            return true;
          })
          .catch(() => false)
          .then((ok) => {
            sealing--;
            // Only after a success: a failed seal is retried by the next event, never in a loop of its own.
            if (ok) after();
          });
      };
      const setState = (state: S) => {
        sendable(state, "state");
        lastState = { value: state };
        pushState(state);
      };
      /** Seals the last word and gives it to the channel, which says it when this client no longer can. */
      const pushWord = (value: T) => {
        wording++;
        queue = queue
          .then(async () => {
            const sealed = await seal(o, epochs, name, "msg", value);
            giveWord!({ c: sealed.c });
            wordEpoch = sealed.epoch;
            return true;
          })
          .catch(() => false)
          .then((ok) => {
            wording--;
            if (ok) after();
          });
      };
      /** After a rotation this client's own state and last word are sealed again under the new epoch (the old one stops opening). */
      const resealIfMoved = () => {
        const e = epochs.get(name);
        if (left || !e) return;
        if (lastState && sealing === 0 && e.epoch > sealedEpoch) pushState(lastState.value);
        if (word && wording === 0 && e.epoch > wordEpoch) pushWord(word.value);
      };
      /**
       * The room's epoch moved (seen by an open or a seal): states that did not open are tried again, the member list
       * is rebuilt, and once the previous epoch's grace ends it is rebuilt again (its states stop showing).
       */
      const epochCheck = () => {
        const e = epochs.get(name);
        if (left || !e || e.epoch === seenEpoch) return;
        const first = seenEpoch < 0;
        seenEpoch = e.epoch;
        // The first epoch this channel sees is not a move: what failed failed under it.
        if (first) return;
        let retry = false;
        for (const [k, x] of states) {
          if (x === "failed") {
            states.delete(k);
            retry = true;
          }
        }
        if (retry) learn();
        version++;
        fire();
        if (graceTimer !== undefined) clearTimeout(graceTimer);
        graceTimer = undefined;
        if (grace > 0 && Number.isFinite(e.movedAt)) {
          graceTimer = setTimeout(
            () => {
              graceTimer = undefined;
              if (left) return;
              version++;
              fire();
            },
            Math.max(0, e.movedAt + grace - Date.now()) + 1,
          );
        }
      };
      /** After any open or seal: what it taught about the epoch, and this client's own state under it. */
      const after = () => {
        epochCheck();
        resealIfMoved();
      };
      if (opts.state !== undefined) setState(opts.state);
      function learn(): void {
        const live = new Set<string>();
        for (const m of raw.members()) {
          const c = m.state?.c;
          if (typeof c !== "string") continue;
          const k = stateKey(m.user, c);
          live.add(k);
          if (states.has(k)) continue;
          states.set(k, "pending");
          void open(o, epochs, name, "state", m.state, m.user).then((r) => {
            // Pruned meanwhile (the member left or changed state): not cached again.
            if (states.get(k) !== "pending") return;
            if (r) states.set(k, { value: r.value as S, epoch: r.epoch });
            else {
              states.set(k, "failed");
              o.onDropped?.(name, "state");
            }
            version++;
            after();
            fire();
          });
        }
        for (const k of states.keys()) if (!live.has(k)) states.delete(k);
      }
      const offChange = raw.onChange(() => {
        learn();
        fire();
      });
      const channel: Channel<T, S> = {
        name: raw.name,
        shard: raw.shard,
        status: () => raw.status(),
        error: () => raw.error(),
        self: () => raw.self(),
        members: () => {
          const members = raw.members();
          if (members === snapRaw && snapVersion === version) return snap;
          snapRaw = members;
          snapVersion = version;
          snap = members.map((m) => {
            const s = typeof m.state?.c === "string" ? states.get(stateKey(m.user, m.state.c)) : undefined;
            // A state opened earlier under an epoch that no longer opens is not shown.
            return { id: m.id, user: m.user, self: m.self, state: typeof s === "object" && acceptable(epochs, name, s.epoch, grace) ? s.value : undefined };
          });
          return snap;
        },
        publish: (data: T) => {
          sendable(data, "data");
          if (left || raw.status() !== "joined") return false;
          queue = queue
            .then(async () => raw.publish({ c: (await seal(o, epochs, name, "msg", data)).c }))
            .catch(() => undefined)
            .finally(after);
          return true;
        },
        setState,
        subscribe: (listener: (m: ChannelMessage<T>) => void) => {
          // They open side by side, and whichever is done first must not overtake: of each member in the order they came (a
          // cursor that is gone, then its last position, would stay for good).
          const last = new Map<string, Promise<void>>();
          return raw.subscribe((m) => {
            const opened = open(o, epochs, name, "msg", m.data, m.user);
            const told = (last.get(m.from) ?? Promise.resolve())
              .then(() => opened)
              .then((r) => {
                after();
                // Checked again once opened: the epoch may have moved (and the grace ended) while it was opening.
                if (!r || left || !acceptable(epochs, name, r.epoch, grace)) return o.onDropped?.(name, "msg");
                listener({ data: r.value as T, from: m.from, user: m.user });
              })
              .catch((e: unknown) => void Promise.reject(e)) // (the listener's: unhandled, as it would be alone, and the next is told)
              .then(() => void (last.get(m.from) === told && last.delete(m.from)));
            last.set(m.from, told);
          });
        },
        onChange: (l: () => void) => {
          const w = () => l();
          changeListeners.add(w);
          return () => changeListeners.delete(w);
        },
        leave: () => {
          left = true;
          // Said under the epoch of now, whatever this client has seen of it (and if it had no key before).
          if (word) pushWord(word.value);
          if (graceTimer !== undefined) clearTimeout(graceTimer);
          offChange();
          changeListeners.clear();
          // What `publish` accepted before (a cursor removal on close) goes out first: the raw handle leaves once the
          // queue settles, or after LEAVE_FLUSH_MS when a seal hangs (a key lookup that never answers).
          let done = false;
          const go = () => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            raw.leave();
          };
          const timer = setTimeout(go, LEAVE_FLUSH_MS);
          void queue.then(go, go);
        },
      };
      // Only over a channel that takes one: whoever uses this one says it by itself otherwise.
      if (!giveWord) return channel;
      return takesLastWord(channel, (data: T) => {
        sendable(data, "data");
        if (left) return;
        word = { value: data };
        pushWord(data);
      });
    },
  };
}
