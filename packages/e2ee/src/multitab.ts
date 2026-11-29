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
 * Locks win over deliveries in flight, without trusting the channel's ordering. Every lock has a random id; every
 * tab keeps the ids of the locks it saw (its own and the others', up to `LOCK_IDS_KEPT`), ALL of them go in EVERY
 * message, and a new tab learns them by `hello`. A tab that learns of a lock it had not seen, from any message (the
 * lock itself, a `want`, a `keys`, an `unlocked` or a reply to `hello`), treats it as that lock: it drops its request
 * in flight and, unlocked, locks itself and passes the id on (to tabs opened after the lock, which never got it). So:
 * a tab that has not seen a lock the asker saw locks on its `want` instead of answering; an answer from a tab that saw
 * a lock the asker had not is dropped; an `unlocked` that misses a lock the receiver saw (sent before it) starts no
 * request; and an answer is imported only if no lock reached the asking tab since it asked (its lock count and
 * `unlockGeneration` are checked in the same synchronous section as the import). So after a `lock()` in any tab, no
 * tab stays unlocked by keys that were in flight, whatever order the messages arrive in.
 *
 * A new tab learns the past locks from the replies to its `hello`; that drops the request it started with, so an
 * unlocked tab answers a `hello` with `unlocked` (its lock ids, all older than its unlock: an unlocked tab that learns
 * of a lock locks) and the new tab asks again, with those ids in its `want`. A tab that has not seen one of them still
 * locks on that `want` instead of answering. Only a lock newer than the answering tab's unlock stops an answer.
 *
 * Limits: a tab remembers the last `LOCK_IDS_KEPT` ids (an older one, seen again, counts as new: one spurious lock,
 * never a missed one). The guarantee above holds while a tab has learned fewer than `LOCK_IDS_KEPT` lock ids since
 * the lock in question: past that, the lock's id is gone from its messages, and a tab that has not seen that lock
 * (unlocked from before it, the lock message still in flight to it) is no longer told of it by them. Every
 * `lock()`, also in a tab already locked, is a new id (reusing one is not safe without ordering: a tab that unlocked
 * after it, its `unlocked` still in flight, would ignore it). A lock is learned only through a tab that saw it (a
 * tab that missed it locks when the lock message, or any message carrying its id, reaches it).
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

/** Every message carries `locks`: the ids of the last locks the sender saw (see the module comment). */
type Msg = { from: string; locks: string[] } & (
  | { t: "lock" }
  | { t: "hello" }
  | { t: "locks" }
  | { t: "unlocked"; who: string }
  | { t: "want"; who: string; req: string; pub: Uint8Array }
  | { t: "keys"; to: string; who: string; req: string; enc: Uint8Array; ct: Uint8Array }
);

/** Lock ids a tab remembers: every one of them goes in each message (32 hex characters each, ~33 KiB at most). */
const LOCK_IDS_KEPT = 1024;

const INFO = utf8("ember-e2ee:v1:tab-keys");
const isStr = (x: unknown): x is string => typeof x === "string" && x.length > 0 && x.length <= 256;
const isBytes = (x: unknown, max: number): x is Uint8Array => x instanceof Uint8Array && x.length > 0 && x.length <= max;
const isLockIds = (x: unknown): x is string[] => Array.isArray(x) && x.length <= LOCK_IDS_KEPT && x.every((i) => typeof i === "string" && i.length === 32);

/** Who a tab is, for the others: user, org and chain generation, hashed (not secret, just compact). */
const whoOf = (u: E2eeUnlock): string => whoHash(u.userId, u.org.state.orgId, u.org.state.chainGen);
const whoHash = (userId: string, orgId: string, chainGen: number): string => hex(sha256(utf8(JSON.stringify(["ember-e2ee:v1:tab-who", userId, orgId, chainGen]))));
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
  /** The ids of the locks this tab saw, oldest first (a Set keeps insertion order). */
  const known = new Set<string>();
  /** Every lock this tab saw, its own and the others': a request it spans is dropped. */
  let locks = 0;
  let pending: { req: string; who: string; secretKey: Bytes; done: (ok: boolean) => void; timer: ReturnType<typeof setTimeout>; locks: number; gen: number } | null = null;

  const recent = (): string[] => [...known];
  const remember = (lid: string) => {
    known.add(lid);
    if (known.size > LOCK_IDS_KEPT) known.delete(known.values().next().value!);
  };
  const post = (m: Msg extends infer M ? (M extends unknown ? Omit<M, "locks"> : never) : never) => {
    if (!closed) ch.postMessage({ ...m, locks: recent() });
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
  /**
   * The lock ids of another tab's message: one this tab had not seen is that lock reaching it (whatever message
   * carried it). Unlocked, it locks (not sent back as a new lock) and passes the ids on, for tabs opened after it.
   */
  const learn = (ids: readonly string[]) => {
    const fresh = ids.filter((i) => !known.has(i));
    if (!fresh.length) return;
    for (const i of fresh) remember(i);
    // Even when already locked: a delivery in flight to this tab must not undo it.
    sawLock();
    if (e2ee.locked) return;
    remote = true;
    try {
      e2ee.lock("tab");
    } finally {
      remote = false;
    }
    post({ t: "locks", from: id });
  };

  const requestUnlock = async (): Promise<boolean> => {
    if (closed || !e2ee.locked) return !e2ee.locked;
    // One request at a time: a call while one is in flight waits for it (checked before and after `identity()`).
    const join = () =>
      new Promise<boolean>((r) => {
        const prev = pending!.done;
        pending!.done = (ok) => (prev(ok), r(ok));
      });
    if (pending) return join();
    const seen = locks;
    const me = await identity();
    if (!me || closed || !e2ee.locked || seen !== locks) return false;
    if (pending) return join();
    const kp = generateHpkeKeyPair(HPKE_CLASSIC);
    const req = hex(randomBytes(16));
    return new Promise<boolean>((done) => {
      pending = { req, who: whoOf(me), secretKey: kp.secretKey, done, timer: setTimeout(() => finish(false), timeoutMs), locks, gen: e2ee.generation };
      post({ t: "want", from: id, who: pending.who, req, pub: kp.publicKey });
    });
  };

  const onMessage = (ev: { data: unknown }) => {
    const m = ev.data as Msg;
    if (closed || typeof m !== "object" || m === null || !isStr(m.from) || m.from === id || !isLockIds(m.locks)) return;
    // First the locks it carries: a lock this tab missed counts before anything the message asks or hands over.
    const had = recent();
    learn(m.locks);
    switch (m.t) {
      case "hello": {
        // Unlocked: `unlocked` carries the lock ids too, and the new tab asks again once it knows them.
        const st = e2ee.getState();
        if (!st.locked && st.userId !== null && st.orgId !== null && st.chainGen !== null) post({ t: "unlocked", from: id, who: whoHash(st.userId, st.orgId, st.chainGen) });
        else if (known.size) post({ t: "locks", from: id });
        return;
      }
      case "unlocked": {
        // Sent before a lock this tab saw (its ids miss one): stale, asks nothing.
        const theirs = new Set(m.locks);
        if (o.autoUnlock !== false && e2ee.locked && isStr(m.who) && had.every((i) => theirs.has(i))) void requestUnlock().catch(() => {});
        return;
      }
      // A malformed message (a bad key, a sealing or an import that throws) is dropped, never an unhandled rejection.
      case "want":
        return void answer(m).catch(() => {});
      case "keys":
        return void receive(m).catch(() => {});
    }
  };

  /** An unlocked tab of the same identity seals its scope keys (`share`) to the asker's ephemeral key. */
  const answer = async (m: Extract<Msg, { t: "want" }>) => {
    // A tab that had not seen a lock the asker saw locked on this very message (`learn`): it answers nothing.
    if (share === false || e2ee.locked || !isStr(m.who) || !isStr(m.req) || !isBytes(m.pub, 32) || m.pub.length !== 32) return;
    const gen = e2ee.generation;
    const seen = locks;
    const me = await identity();
    if (!me || whoOf(me) !== m.who || !unlockedAs(e2ee, me) || gen !== e2ee.generation || seen !== locks) return;
    const x = E2eeKeyring.exportSecrets(e2ee.keyring, { orgId: me.org.state.orgId, chainGen: me.org.state.chainGen, all: share === "all" });
    const pt = encodeExport(x);
    E2eeKeyring.zeroizeExport(x);
    try {
      const { enc, ct } = await hpkeSeal(HPKE_CLASSIC, m.pub, pt, { info: INFO, aad: aadOf(m.who, m.req, id, m.from) });
      const again = await identity();
      // ---- synchronous section: locked, switched or behind a lock while sealing: nothing goes out.
      if (gen !== e2ee.generation || e2ee.locked || seen !== locks || !again || whoOf(again) !== m.who || !unlockedAs(e2ee, again)) return;
      post({ t: "keys", from: id, to: m.from, who: m.who, req: m.req, enc, ct });
    } finally {
      zeroize(pt);
    }
  };

  /** The asking tab opens the first answer to its request and unlocks with its OWN verified session. */
  const receive = async (m: Extract<Msg, { t: "keys" }>) => {
    const p = pending;
    // An answer from a tab that saw a lock this one had not was dropped by `learn` (no `pending` left).
    if (!p || m.to !== id || m.req !== p.req || m.who !== p.who || !isBytes(m.enc, 64) || !isBytes(m.ct, 1 << 24)) return;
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
    if (remote) return;
    remember(hex(randomBytes(16)));
    post({ t: "lock", from: id });
  });
  const offUnlock = e2ee.onUnlock((u) => post({ t: "unlocked", from: id, who: whoOf(u) }));
  post({ t: "hello", from: id });
  if (o.autoUnlock !== false && e2ee.locked) void requestUnlock().catch(() => {});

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
