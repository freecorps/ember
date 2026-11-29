// `@freecorps/ember-presence/e2ee`: presence, typing and cursors end to end encrypted (docs/design/e2ee.md §9.2
// `presence`, PR 8). The shard relays ciphertext it cannot read; `Presence` works unchanged on top.
//
//   // ember/ember.config.ts: the shard checks only the envelope's shape (it never sees a cursor or a name)
//   defineApp({ channels: { "room:*": encryptedChannel({ authorize: (identity) => identity !== null }) } });
//   // client: the room key is the room's Scope Key from the E2EE keyring (`@freecorps/ember-e2ee`), by epoch
//   const source = encryptedChannels(client, { key: (room, epoch) => keyring.roomKey(room, epoch) });
//   const presence = new Presence(source, "room:42", { state: { name: "Ana" } });
//
// Each payload and each member state is AES-256-GCM under `HKDF-SHA256(roomKey, salt = "ember-presence:v1", info =
// channel name)` with a fresh random 96-bit IV, AAD = `"ember-presence:v1" ‖ 0x00 ‖ kind ‖ 0x00 ‖ channel name ‖ 0x00 ‖
// epoch` (kind: `msg` or `state`): a ciphertext moved to another room, kind or epoch does not open. On the wire:
// `{ c: "<epoch>.<base64url(iv ‖ ct)>" }`. A message that does not open (another key, tampered) is dropped.
//
// What the shard still sees: who is in which room and when (the channel name, the members' identities from their
// tokens), the size and timing of each message (a cursor move is a small message; pad your state if its length
// matters). It can drop, delay or replay a message within the same room and epoch (ephemeral data: a replayed cursor is
// a stale position); it cannot read or forge one. WebCrypto only (browsers, Workers, React Native with a polyfill).

import { v } from "@freecorps/ember-values";
import type { ChannelDefinition, ChannelRequest, Identity } from "@freecorps/ember-server";
import type { Channel, ChannelMember, ChannelMessage, ChannelOptions } from "@freecorps/ember-client";
import type { ChannelSource } from "./presence.ts";

const LABEL = "ember-presence:v1";
const enc = new TextEncoder();
const dec = new TextDecoder();
/** Characters of a ciphertext payload / state (a state goes in the 512-character member state). */
export const ENCRYPTED_PAYLOAD_MAX = 8192;
export const ENCRYPTED_STATE_MAX = 500;

type Sealed = { c: string };
const sealedV = (max: number) => v.object({ c: v.string().max(max) });

/** The channel definition of an encrypted room: payload and state are `{ c }` ciphertexts. */
export function encryptedChannel(o: { authorize: (identity: Identity | null, channel: ChannelRequest) => boolean }): ChannelDefinition {
  return { authorize: o.authorize, payload: sealedV(ENCRYPTED_PAYLOAD_MAX), state: sealedV(ENCRYPTED_STATE_MAX) } as ChannelDefinition;
}

/** The room key for `epoch` (the current one when `epoch` is undefined), or null when this client has none. */
export type RoomKeys = (room: string, epoch?: number) => { epoch: number; key: Uint8Array } | null | Promise<{ epoch: number; key: Uint8Array } | null>;

export interface EncryptedChannelsOptions {
  key: RoomKeys;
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

const aad = (kind: "msg" | "state", room: string, epoch: number) => enc.encode(`${LABEL}\0${kind}\0${room}\0${epoch}`);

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

async function seal(o: EncryptedChannelsOptions, room: string, kind: "msg" | "state", value: unknown): Promise<Sealed> {
  const k = await o.key(room);
  if (!k) throw new Error("presence e2ee: no room key");
  const iv = globalThis.crypto.getRandomValues(new Uint8Array(12));
  const ct = new Uint8Array(await globalThis.crypto.subtle.encrypt({ name: "AES-GCM", iv, additionalData: aad(kind, room, k.epoch) }, await roomKey(k.key, room), enc.encode(JSON.stringify(value))));
  const out = new Uint8Array(12 + ct.length);
  out.set(iv);
  out.set(ct, 12);
  return { c: `${k.epoch}.${b64url(out)}` };
}

/** The value of a sealed payload, or undefined when it does not open. */
async function open(o: EncryptedChannelsOptions, room: string, kind: "msg" | "state", x: unknown): Promise<{ value: unknown } | undefined> {
  try {
    const c = (x as Partial<Sealed> | null)?.c;
    const m = typeof c === "string" ? /^(\d{1,15})\.([A-Za-z0-9_-]+)$/.exec(c) : null;
    if (!m) return undefined;
    const epoch = Number(m[1]);
    const k = await o.key(room, epoch);
    if (!k || k.epoch !== epoch) return undefined;
    const bytes = fromB64url(m[2]!);
    if (bytes.length < 28) return undefined;
    const plain = await globalThis.crypto.subtle.decrypt({ name: "AES-GCM", iv: bytes.subarray(0, 12), additionalData: aad(kind, room, epoch) }, await roomKey(k.key, room), bytes.subarray(12));
    return { value: JSON.parse(dec.decode(plain)) };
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
  return {
    channel<T = unknown, S = unknown>(name: string, opts: ChannelOptions<S> = {}): Channel<T, S> {
      const raw = client.channel<Sealed, Sealed>(name, { ...(opts.shard !== undefined ? { shard: opts.shard } : {}) });
      let queue: Promise<unknown> = Promise.resolve();
      const changeListeners = new Set<() => void>();
      const states = new Map<string, { value: S } | null>();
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
      const setState = (state: S) => {
        queue = queue.then(async () => raw.setState(await seal(o, name, "state", state))).catch(() => undefined);
      };
      if (opts.state !== undefined) setState(opts.state);
      const learn = () => {
        for (const m of raw.members()) {
          const c = m.state?.c;
          if (typeof c !== "string" || states.has(c)) continue;
          states.set(c, null);
          void open(o, name, "state", m.state).then((r) => {
            if (r) states.set(c, { value: r.value as S });
            else o.onDropped?.(name, "state");
            version++;
            fire();
          });
        }
      };
      const offChange = raw.onChange(() => {
        learn();
        fire();
      });
      return {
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
            const s = typeof m.state?.c === "string" ? states.get(m.state.c) : undefined;
            return { id: m.id, user: m.user, self: m.self, state: s ? s.value : undefined };
          });
          return snap;
        },
        publish: (data: T) => {
          if (raw.status() !== "joined") return false;
          queue = queue.then(async () => raw.publish(await seal(o, name, "msg", data))).catch(() => undefined);
          return true;
        },
        setState,
        subscribe: (listener: (m: ChannelMessage<T>) => void) =>
          raw.subscribe((m) => {
            void open(o, name, "msg", m.data).then((r) => {
              if (!r) return o.onDropped?.(name, "msg");
              listener({ data: r.value as T, from: m.from, user: m.user });
            });
          }),
        onChange: (l: () => void) => {
          const w = () => l();
          changeListeners.add(w);
          return () => changeListeners.delete(w);
        },
        leave: () => {
          offChange();
          changeListeners.clear();
          raw.leave();
        },
      };
    },
  };
}
