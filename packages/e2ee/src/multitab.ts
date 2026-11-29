/**
 * `@freecorps/ember-e2ee/multitab`: one unlock for every tab of an origin, in RAM (docs/design/e2ee.md §8.3, PR 5).
 *
 *   e2eeMultiTab(e2ee, { identity: () => (session ? { userId, org: verifiedOrg } : null) });
 *
 * Over a `BroadcastChannel` (`ember-e2ee:<name>`), never storage: no key is written to `localStorage`,
 * `sessionStorage`, IndexedDB nor anywhere else; a closed browser forgets them.
 * - A locked tab that knows who it is (`identity()`: ITS OWN verified session, never another tab's word) asks for
 *   the keys with a fresh X25519 key (`want`). An unlocked tab of the SAME identity (user, org, chain generation: the
 *   asker's word, its own `identity()` AND the session it is unlocked with) answers with its keys sealed to that key
 *   (HPKE, `keys`): by default (`share: "scopes"`) the scope secrets of that org and generation only, never the User
 *   Keys nor the signing keys (`share: "all"` opts in; `share: false` never answers). The asking tab checks the
 *   export's shape, imports it and unlocks with its own verified org. One request at a time, the first answer wins,
 *   the ephemeral secret is zeroized after it.
 * - An unlock tells the others (`unlocked`), so a tab waiting for keys asks again.
 * - `lock()`, sign-out, `authExpired`, an account switch or ANY `keyring.clear()` (`keyring.onClear`, the PR 3
 *   requirement) tell every tab (`lock`): each one locks (keys zeroized, decryption cache purged, values decoded
 *   again) and drops its own request in flight. A remote lock is not sent back.
 *
 * Locks win over deliveries in flight. Every tab keeps a lock clock (a Lamport counter: +1 on its own lock, the max
 * of the others' on theirs; a new tab learns it with `hello`). A request carries the asker's clock and is answered
 * only by a tab whose clock is not behind it (one that has not seen a lock the asker saw answers nothing until it has,
 * and then it is locked); an `unlocked` behind the receiver's clock (sent before a lock it saw) starts no request; and
 * an answer is imported only if no lock reached the asking tab since it asked (its lock count and
 * `unlockGeneration` are checked in the same synchronous section as the import). So after a `lock()` in any tab, no
 * tab stays unlocked by keys that were in flight.
 *
 * What it does not protect against: code running in the origin (an XSS, a malicious dependency). Such code can read
 * the keys in RAM of the tab it runs in, and also, from ANY tab of the origin and without user interaction, ask an
 * unlocked tab for the keys like a locked tab would: one unlocked tab is enough to hand the scope secrets (with
 * `share: "all"`, every key) to script in another, possibly forgotten, tab. That is why the default shares the scope
 * secrets only, and why an app that does not need it should pass `share: false` (or not use this module). The
 * sealing keeps the keys out of the channel's messages in clear; it is no barrier against the origin's own code.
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
  /**
   * What this tab hands to another tab of the same identity that asks: `"scopes"` (default: the scope secrets of the
   * unlocked org and generation), `"all"` (also the User Keys and signing keys), or `false` (never answers; this
   * tab can still ask). See the module comment: any script of the origin can ask.
   */
  share?: "scopes" | "all" | false;
  /** Injected (tests, older browsers): default `globalThis.BroadcastChannel`; without one, nothing is shared. */
  BroadcastChannel?: E2eeBroadcastChannelConstructor | null;
};

export type E2eeMultiTab = {
  /** Asks the other tabs for the keys now; true when this tab got them and unlocked. */
  requestUnlock(): Promise<boolean>;
  close(): void;
};

type Msg =
  | { t: "lock"; from: string; clock: number }
  | { t: "hello"; from: string }
  | { t: "clock"; from: string; clock: number }
  | { t: "unlocked"; from: string; who: string; clock: number }
  | { t: "want"; from: string; who: string; req: string; pub: Uint8Array; clock: number }
  | { t: "keys"; from: string; to: string; who: string; req: string; enc: Uint8Array; ct: Uint8Array; clock: number };

const INFO = utf8("ember-e2ee:v1:tab-keys");
const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
const isBytes = (x: unknown, max: number): x is Uint8Array => x instanceof Uint8Array && x.length > 0 && x.length <= max;
const isClock = (x: unknown): x is number => Number.isSafeInteger(x) && (x as number) >= 0;

/** Who a tab is, for the others: user, org and chain generation, hashed (not secret, just compact). */
const whoOf = (u: E2eeUnlock): string => hex(sha256(utf8(JSON.stringify(["ember-e2ee:v1:tab-who", u.userId, u.org.state.orgId, u.org.state.chainGen]))));
const aadOf = (who: string, req: string, from: string, to: string): Bytes => utf8(JSON.stringify([who, req, from, to]));
/** `u` is the identity `e2ee` is unlocked with (user, org and chain generation). */
const unlockedAs = (e2ee: E2eeClient, u: E2eeUnlock): boolean => {
  const st = e2ee.getState();
  return !st.locked && st.userId === u.userId && st.orgId === u.org.state.orgId && st.chainGen === u.org.state.chainGen;
};

/** A keyring export as bytes (Ember's tagged JSON: `Uint8Array`s as `$bytes`), and back (its shape is checked on import). */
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
  const share = o.share ?? "scopes";
  let closed = false;
  /** Applying another tab's lock: the resulting `keyring.onClear` is not sent back. */
  let remote = false;
  /** The lock clock (Lamport, see the module comment). */
  let clock = 0;
  /** Every lock this tab saw, its own and the others': a request it spans is dropped. */
  let locks = 0;
  let pending: { req: string; who: string; secretKey: Bytes; done: (ok: boolean) => void; timer: ReturnType<typeof setTimeout>; locks: number; gen: number; clock: number } | null = null;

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
  /** A lock (here or elsewhere): the request in flight, if any, is dropped. */
  const sawLock = () => {
    locks++;
    finish(false);
  };

  const requestUnlock = async (): Promise<boolean> => {
    if (closed || !e2ee.locked) return !e2ee.locked;
    const seen = locks;
    const me = await identity();
    if (!me || closed || !e2ee.locked || seen !== locks) return false;
    if (pending) return new Promise((r) => {
      const prev = pending!.done;
      pending!.done = (ok) => (prev(ok), r(ok));
    });
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const req = hex(randomBytes(16));
    return new Promise<boolean>((done) => {
      pending = { req, who: whoOf(me), secretKey: kp.secretKey, done, timer: setTimeout(() => finish(false), timeoutMs), locks, gen: e2ee.generation, clock };
      post({ t: "want", from: id, who: pending.who, req, pub: kp.publicKey, clock });
    });
  };

  const onMessage = (ev: { data: unknown }) => {
    const m = ev.data as Msg;
    if (closed || typeof m !== "object" || m === null || !isStr(m.from) || m.from === id) return;
    switch (m.t) {
      case "lock": {
        if (!isClock(m.clock)) return;
        clock = Math.max(clock, m.clock);
        // Even when already locked: a delivery in flight to this tab must not undo it.
        sawLock();
        if (e2ee.locked) return;
        remote = true;
        try {
          e2ee.lock("tab");
        } finally {
          remote = false;
        }
        return;
      }
      case "hello":
        if (clock > 0) post({ t: "clock", from: id, clock });
        return;
      case "clock":
        if (isClock(m.clock)) clock = Math.max(clock, m.clock);
        return;
      case "unlocked":
        // Sent before a lock this tab saw: stale, asks nothing.
        if (o.autoUnlock !== false && e2ee.locked && isStr(m.who) && isClock(m.clock) && m.clock >= clock) void requestUnlock();
        return;
      case "want":
        return void answer(m);
      case "keys":
        return void receive(m);
    }
  };

  /** An unlocked tab of the same identity seals its scope keys (`share`) to the asker's ephemeral key. */
  const answer = async (m: Extract<Msg, { t: "want" }>) => {
    // A tab behind the asker's clock has not seen a lock the asker saw: it answers nothing (it is about to lock).
    if (share === false || e2ee.locked || !isStr(m.who) || !isStr(m.req) || !isBytes(m.pub, 32) || m.pub.length !== 32 || !isClock(m.clock) || m.clock > clock) return;
    const me = await identity();
    if (!me || whoOf(me) !== m.who || !unlockedAs(e2ee, me) || m.clock > clock) return;
    const gen = e2ee.generation;
    const seen = locks;
    const x = E2eeKeyring.exportSecrets(e2ee.keyring, { orgId: me.org.state.orgId, chainGen: me.org.state.chainGen, all: share === "all" });
    const pt = encodeExport(x);
    E2eeKeyring.zeroizeExport(x);
    try {
      const { enc, ct } = await hpkeSeal(HPKE_CLASSIC, m.pub, pt, { info: INFO, aad: aadOf(m.who, m.req, id, m.from) });
      const again = await identity();
      // ---- synchronous section: locked, switched or behind a lock while sealing: nothing goes out.
      if (gen !== e2ee.generation || e2ee.locked || seen !== locks || !again || whoOf(again) !== m.who || !unlockedAs(e2ee, again)) return;
      post({ t: "keys", from: id, to: m.from, who: m.who, req: m.req, enc, ct, clock });
    } finally {
      zeroize(pt);
    }
  };

  /** The asking tab opens the first answer to its request and unlocks with its OWN verified session. */
  const receive = async (m: Extract<Msg, { t: "keys" }>) => {
    const p = pending;
    if (!p || m.to !== id || m.req !== p.req || m.who !== p.who || !isBytes(m.enc, 64) || !isBytes(m.ct, 1 << 24) || !isClock(m.clock) || m.clock < p.clock) return;
    let pt: Bytes | undefined;
    let x: KeyringExport | null = null;
    try {
      pt = await hpkeOpen(HPKE_CLASSIC, p.secretKey, m.enc, m.ct, { info: INFO, aad: aadOf(p.who, p.req, m.from, id) });
      x = decodeExport(pt);
    } catch {
      return;
    } finally {
      // `zeroize` takes undefined (an open that threw assigned nothing).
      zeroize(pt);
    }
    if (!x) return;
    try {
      const me = await identity();
      if (pending !== p) return;
      // ---- synchronous section: no lock since the request (here or reported by another tab), same generation,
      // still locked, still this identity; then the import and the unlock, no await in between.
      if (p.locks !== locks || p.gen !== e2ee.generation || !e2ee.locked || !me || whoOf(me) !== p.who) return finish(false);
      try {
        E2eeKeyring.importSecrets(e2ee.keyring, x, { orgId: me.org.state.orgId, chainGen: me.org.state.chainGen });
      } catch {
        return finish(false);
      }
      e2ee.unlock(me);
      finish(true);
    } finally {
      E2eeKeyring.zeroizeExport(x);
    }
  };

  ch.addEventListener("message", onMessage);
  const offClear = e2ee.keyring.onClear(() => {
    sawLock();
    if (!remote) post({ t: "lock", from: id, clock: ++clock });
  });
  const offUnlock = e2ee.onUnlock((u) => post({ t: "unlocked", from: id, who: whoOf(u), clock }));
  post({ t: "hello", from: id });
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
