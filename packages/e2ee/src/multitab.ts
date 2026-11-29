/**
 * `@freecorps/ember-e2ee/multitab`: one unlock for every tab of an origin, in RAM (docs/design/e2ee.md §8.3, PR 5).
 *
 *   e2eeMultiTab(e2ee, { identity: () => (session ? { userId, org: verifiedOrg } : null) });
 *
 * Over a `BroadcastChannel` (`ember-e2ee:<name>`), never storage: no key is written to `localStorage`,
 * `sessionStorage`, IndexedDB nor anywhere else; a closed browser forgets them.
 * - A locked tab that knows who it is (`identity()`: ITS OWN verified session, never another tab's word) asks for
 *   the keys with a fresh X25519 key (`want`). An unlocked tab of the SAME identity (user, org, chain generation)
 *   answers with its keyring sealed to that key (HPKE, `keys`); the asking tab imports it and unlocks with its own
 *   verified org. One request at a time, the first answer wins, the ephemeral secret is zeroized after it.
 * - An unlock tells the others (`unlocked`), so a tab waiting for keys asks again.
 * - `lock()`, sign-out, `authExpired`, an account switch or ANY `keyring.clear()` (`keyring.onClear`, the PR 3
 *   requirement) tell every tab (`lock`): each one locks (keys zeroized, decryption cache purged, values decoded
 *   again). A remote lock is not sent back.
 *
 * What it does not protect against: code running in the origin (it can read the keys in RAM or ask for them like a
 * tab). The sealing keeps the keys out of the channel's messages in clear.
 */
import { decodeJson, encodeJsonStable } from "@freecorps/ember-values";
import { hex, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { generateHpkeKeyPair, hpkeOpen, hpkeSeal, HPKE_CLASSIC } from "./crypto/hpke.ts";
import { randomBytes } from "./crypto/provider.ts";
import { E2eeKeyring, type KeyringExport } from "./keys.ts";
import type { E2eeClient, E2eeUnlock } from "./client-plugin.ts";

export interface E2eeBroadcastChannelLike {
  postMessage(message: unknown): void;
  addEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  removeEventListener(type: "message", listener: (ev: { data: unknown }) => void): void;
  close(): void;
}
export type E2eeBroadcastChannelConstructor = new (name: string) => E2eeBroadcastChannelLike;

export type E2eeMultiTabOptions = {
  /** Tabs with the same name share the unlock. Default `"default"`. */
  name?: string;
  /** This tab's own verified session (the app's sign-in and its own org verification), or null when it has none. */
  identity: () => E2eeUnlock | null | Promise<E2eeUnlock | null>;
  /** Ask the other tabs for the keys when locked (on start and when one unlocks). Default true. */
  autoUnlock?: boolean;
  /** How long a request for keys waits (ms). Default 1000. */
  timeoutMs?: number;
  /** Injected (tests, older browsers): default `globalThis.BroadcastChannel`; without one, nothing is shared. */
  BroadcastChannel?: E2eeBroadcastChannelConstructor | null;
};

export type E2eeMultiTab = {
  /** Asks the other tabs for the keys now; true when this tab got them and unlocked. */
  requestUnlock(): Promise<boolean>;
  close(): void;
};

type Msg =
  | { t: "lock"; from: string }
  | { t: "unlocked"; from: string; who: string }
  | { t: "want"; from: string; who: string; req: string; pub: Uint8Array }
  | { t: "keys"; from: string; to: string; who: string; req: string; enc: Uint8Array; ct: Uint8Array };

const INFO = utf8("ember-e2ee:v1:tab-keys");
const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
const isBytes = (x: unknown, max: number): x is Uint8Array => x instanceof Uint8Array && x.length > 0 && x.length <= max;

/** Who a tab is, for the others: user, org and chain generation, hashed (not secret, just compact). */
const whoOf = (u: E2eeUnlock): string => hex(sha256(utf8(JSON.stringify(["ember-e2ee:v1:tab-who", u.userId, u.org.state.orgId, u.org.state.chainGen]))));
const aadOf = (who: string, req: string, from: string, to: string): Bytes => utf8(JSON.stringify([who, req, from, to]));

/** A keyring export as bytes (Ember's tagged JSON: `Uint8Array`s as `$bytes`), and back. */
const encodeExport = (x: KeyringExport): Bytes => utf8(encodeJsonStable(x));
function decodeExport(b: Uint8Array): KeyringExport | null {
  try {
    const x = decodeJson(new TextDecoder().decode(b)) as KeyringExport;
    if (!x || !Array.isArray(x.scopes) || !Array.isArray(x.userKeys) || !Array.isArray(x.signers)) return null;
    return x;
  } catch {
    return null;
  }
}

/** Shares `e2ee`'s unlock between the tabs of this origin (see the module comment). */
export function e2eeMultiTab(e2ee: E2eeClient, o: E2eeMultiTabOptions): E2eeMultiTab {
  const BC = o.BroadcastChannel === undefined ? (globalThis as { BroadcastChannel?: E2eeBroadcastChannelConstructor }).BroadcastChannel : o.BroadcastChannel;
  if (!BC) return { requestUnlock: async () => false, close: () => {} };
  const ch = new BC(`ember-e2ee:${o.name ?? "default"}`);
  const id = hex(randomBytes(16));
  const timeoutMs = o.timeoutMs ?? 1000;
  let closed = false;
  /** Applying another tab's lock: the resulting `keyring.onClear` is not sent back. */
  let remote = false;
  let pending: { req: string; who: string; secretKey: Bytes; done: (ok: boolean) => void; timer: ReturnType<typeof setTimeout> } | null = null;

  const post = (m: Msg) => {
    if (!closed) ch.postMessage(m);
  };
  const identity = async (): Promise<E2eeUnlock | null> => {
    try {
      return (await o.identity()) ?? null;
    } catch {
      return null;
    }
  };
  const finish = (ok: boolean) => {
    const p = pending;
    if (!p) return;
    pending = null;
    clearTimeout(p.timer);
    zeroize(p.secretKey);
    p.done(ok);
  };

  const requestUnlock = async (): Promise<boolean> => {
    if (closed || !e2ee.locked) return !e2ee.locked;
    const me = await identity();
    if (!me || closed || !e2ee.locked) return false;
    if (pending) return new Promise((r) => {
      const prev = pending!.done;
      pending!.done = (ok) => (prev(ok), r(ok));
    });
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const req = hex(randomBytes(16));
    return new Promise<boolean>((done) => {
      pending = { req, who: whoOf(me), secretKey: kp.secretKey, done, timer: setTimeout(() => finish(false), timeoutMs) };
      post({ t: "want", from: id, who: pending.who, req, pub: kp.publicKey });
    });
  };

  const onMessage = (ev: { data: unknown }) => {
    const m = ev.data as Msg;
    if (closed || typeof m !== "object" || m === null || !isStr(m.from) || m.from === id) return;
    switch (m.t) {
      case "lock": {
        if (e2ee.locked) return;
        remote = true;
        try {
          e2ee.lock("tab");
        } finally {
          remote = false;
        }
        return;
      }
      case "unlocked":
        if (o.autoUnlock !== false && e2ee.locked && isStr(m.who)) void requestUnlock();
        return;
      case "want":
        return void answer(m);
      case "keys":
        return void receive(m);
    }
  };

  /** An unlocked tab of the same identity seals its keyring to the asker's ephemeral key. */
  const answer = async (m: Extract<Msg, { t: "want" }>) => {
    if (e2ee.locked || !isStr(m.who) || !isStr(m.req) || !isBytes(m.pub, 32) || m.pub.length !== 32) return;
    const me = await identity();
    if (!me || whoOf(me) !== m.who || e2ee.locked) return;
    const gen = e2ee.generation;
    const x = E2eeKeyring.exportSecrets(e2ee.keyring);
    const pt = encodeExport(x);
    E2eeKeyring.zeroizeExport(x);
    try {
      const { enc, ct } = await hpkeSeal(HPKE_CLASSIC, m.pub, pt, { info: INFO, aad: aadOf(m.who, m.req, id, m.from) });
      // Locked while sealing: nothing goes out.
      if (gen !== e2ee.generation || e2ee.locked) return;
      post({ t: "keys", from: id, to: m.from, who: m.who, req: m.req, enc, ct });
    } finally {
      zeroize(pt);
    }
  };

  /** The asking tab opens the first answer to its request and unlocks with its OWN verified session. */
  const receive = async (m: Extract<Msg, { t: "keys" }>) => {
    const p = pending;
    if (!p || m.to !== id || m.req !== p.req || m.who !== p.who || !isBytes(m.enc, 64) || !isBytes(m.ct, 1 << 24)) return;
    let pt: Bytes | undefined;
    let x: KeyringExport | null = null;
    try {
      pt = await hpkeOpen(HPKE_CLASSIC, p.secretKey, m.enc, m.ct, { info: INFO, aad: aadOf(p.who, p.req, m.from, id) });
      x = decodeExport(pt);
    } catch {
      return;
    } finally {
      zeroize(pt);
    }
    if (!x || pending !== p) return;
    try {
      const me = await identity();
      if (!me || whoOf(me) !== p.who || pending !== p || !e2ee.locked) return finish(false);
      E2eeKeyring.importSecrets(e2ee.keyring, x);
      e2ee.unlock(me);
      finish(true);
    } finally {
      E2eeKeyring.zeroizeExport(x);
    }
  };

  ch.addEventListener("message", onMessage);
  const offClear = e2ee.keyring.onClear(() => {
    if (!remote) post({ t: "lock", from: id });
  });
  const offUnlock = e2ee.onUnlock((u) => post({ t: "unlocked", from: id, who: whoOf(u) }));
  if (o.autoUnlock !== false && e2ee.locked) void requestUnlock();

  return {
    requestUnlock,
    close: () => {
      if (closed) return;
      finish(false);
      closed = true;
      offClear();
      offUnlock();
      ch.removeEventListener("message", onMessage);
      ch.close();
    },
  };
}
