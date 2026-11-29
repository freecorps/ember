/**
 * `e2eeMultiTab` (PR 5): one unlock for the tabs of an origin, in RAM over a `BroadcastChannel` (Node's, between the
 * "tabs" of this test; Chromium's in test/browser). Skipped in workerd.
 *   - a locked tab of the same identity gets the keys sealed to its ephemeral key and unlocks with its OWN org;
 *   - another identity gets nothing;
 *   - `lock()`, sign-out and a direct `keyring.clear()` lock (keys zeroized, cache purged) every tab.
 */
import { describe, expect, inject, it } from "vitest";
import type { QuerySnapshot } from "@freecorps/ember-client";
import { e2eeClient, type E2eeClient } from "../src/client-plugin.ts";
import { e2eeMultiTab, type E2eeMultiTab } from "../src/multitab.ts";
import { api, client, manifest, server, tick, until, world, type Msg } from "./client-world.ts";
import { constantTimeEqual } from "../src/crypto/bytes.ts";

// workerd has a BroadcastChannel that delivers nothing between instances (a Worker has no tabs): Node and Chromium only.
const hasBC = typeof (globalThis as { BroadcastChannel?: unknown }).BroadcastChannel === "function" && inject("runtime") !== "workerd";

function collect<T>() {
  const seen: QuerySnapshot<T>[] = [];
  return { seen, cb: (s: QuerySnapshot<T>) => seen.push(s), last: () => seen[seen.length - 1] };
}

describe.skipIf(!hasBC)("e2eeMultiTab", () => {
  it("shares the unlock with a tab of the same identity, never another; lock and sign-out lock every tab", async () => {
    const name = `t${Math.random()}`;
    const w = world();
    const s = server();
    const tabs: Array<{ e2ee: E2eeClient; mt: E2eeMultiTab; c: ReturnType<typeof client> }> = [];
    const open = (userId: string, o: { keys?: boolean } = {}) => {
      const e2ee = e2eeClient({ manifest });
      if (o.keys) {
        w.fill(e2ee.keyring);
        e2ee.unlock({ userId, org: w.verify() });
      }
      const c = client(s, [e2ee.plugin]);
      const mt = e2eeMultiTab(e2ee, { name, identity: () => ({ userId, org: w.verify() }), timeoutMs: 300 });
      tabs.push({ e2ee, mt, c });
      return { e2ee, mt, c };
    };
    const a = open("ana", { keys: true });
    await a.c.mutation(api.messages.send, { mailboxId: "mbx_1", folder: "inbox", subject: "shared unlock", body: "x" });
    // Tab B starts locked and asks: it gets the keys.
    const b = open("ana");
    await until(() => !b.e2ee.locked);
    // The same scope secrets, byte for byte (not just as many).
    expect(b.e2ee.keyring.size).toBe(a.e2ee.keyring.size);
    for (const scope of w.secrets.keys()) expect(constantTimeEqual(b.e2ee.keyring.scopeSecret(w.ref(scope))!, w.secrets.get(scope)!)).toBe(true);
    const shown = collect<Msg[]>();
    b.c.subscribe(api.messages.list, { mailboxId: "mbx_1" }, {}, shown.cb);
    await until(() => shown.last()?.value?.[0]?.subject === "shared unlock");
    // Another user in the same origin: nothing.
    const eve = open("eve");
    expect(await eve.mt.requestUnlock()).toBe(false);
    expect(eve.e2ee.locked).toBe(true);
    expect(eve.e2ee.keyring.size).toBe(0);

    // lock() in A: B locks (keys zeroized, nothing decoded shown).
    a.e2ee.lock();
    await until(() => b.e2ee.locked);
    expect(b.e2ee.keyring.size).toBe(0);
    expect(shown.last()!.status).toBe("error");
    expect(shown.last()!.error).toMatchObject({ code: "E2eeLocked" });

    // A unlocks again: B (waiting, autoUnlock) asks and gets them back.
    w.fill(a.e2ee.keyring);
    a.e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => !b.e2ee.locked && shown.last()?.status === "success");

    // Sign-out in B: A locks.
    b.c.setAuth(undefined);
    await until(() => a.e2ee.locked);
    expect(a.e2ee.keyring.size).toBe(0);
    expect(b.e2ee.locked).toBe(true);

    // A direct keyring.clear() (the app's own sign-out path) is a lock everywhere too.
    w.fill(a.e2ee.keyring);
    a.e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => !b.e2ee.locked);
    b.e2ee.keyring.clear();
    await until(() => a.e2ee.locked);
    expect(b.e2ee.locked).toBe(true);

    for (const t of tabs) {
      t.mt.close();
      t.c.close();
    }
  });

  /** A `BroadcastChannel` that runs `onKeys` right after this tab posts its `keys` answer (the probes' hook). */
  const hooked = () => {
    const BC = globalThis.BroadcastChannel;
    const hook: { onKeys: (() => void) | null } = { onKeys: null };
    class HookBC extends BC {
      override postMessage(m: unknown) {
        super.postMessage(m);
        if ((m as { t?: string }).t === "keys" && hook.onKeys) {
          const f = hook.onKeys;
          hook.onKeys = null;
          f();
        }
      }
    }
    return { hook, HookBC };
  };
  type Tab = { e2ee: E2eeClient; c: ReturnType<typeof client>; mt: E2eeMultiTab };
  const tabsOf = (o: { autoUnlock?: boolean; share?: "scopes" | "all" | false } = {}) => {
    const name = `t${Math.random()}`;
    const w = world();
    const s = server();
    const all: Tab[] = [];
    const mk = (keys: boolean, bc?: unknown, identity: () => string = () => "ana"): Tab => {
      const e2ee = e2eeClient({ manifest });
      if (keys) {
        w.fill(e2ee.keyring);
        e2ee.unlock({ userId: "ana", org: w.verify() });
      }
      const c = client(s, [e2ee.plugin]);
      const mt = e2eeMultiTab(e2ee, { name, identity: () => ({ userId: identity(), org: w.verify() }), timeoutMs: 400, autoUnlock: o.autoUnlock ?? false, ...(o.share !== undefined ? { share: o.share } : {}), ...(bc ? { BroadcastChannel: bc as never } : {}) });
      const t = { e2ee, c, mt };
      all.push(t);
      return t;
    };
    const close = () => all.forEach((t) => (t.mt.close(), t.c.close()));
    return { w, mk, close };
  };

  it("B1 (P4): a lock in another tab while keys are in flight to a locked tab is never undone", async () => {
    const { mk, close } = tabsOf();
    const { hook, HookBC } = hooked();
    const B = mk(true, HookBC);
    const C = mk(true);
    const A = mk(false);
    // The user locks in C right after B sent A the keys (A has them in the channel, not opened yet).
    hook.onKeys = () => C.e2ee.lock();
    const got = await A.mt.requestUnlock();
    await tick(100);
    expect(got).toBe(false);
    expect([A, B, C].map((t) => t.e2ee.locked)).toEqual([true, true, true]);
    expect(A.e2ee.keyring.size).toBe(0);
    close();
  });

  it("B1 (P4b): with autoUnlock, the answering tab locking right after answering leaves every tab locked", async () => {
    const { mk, close } = tabsOf({ autoUnlock: true });
    const { hook, HookBC } = hooked();
    const B = mk(true, HookBC);
    hook.onKeys = () => B.e2ee.lock();
    const A = mk(false);
    const C = mk(false);
    await tick(400);
    expect([A, B, C].map((t) => t.e2ee.locked)).toEqual([true, true, true]);
    expect(A.e2ee.keyring.size + C.e2ee.keyring.size).toBe(0);
    close();
  });

  it("B1: a sign-out right after answering leaves every tab locked, and an unlock afterwards is shared again", async () => {
    const { w, mk, close } = tabsOf({ autoUnlock: true });
    const { hook, HookBC } = hooked();
    const B = mk(true, HookBC);
    hook.onKeys = () => B.e2ee.plugin.session!("signOut");
    const A = mk(false);
    await tick(400);
    expect([A.e2ee.locked, B.e2ee.locked]).toEqual([true, true]);
    // A real unlock later (the user signs in again in B) is shared as usual.
    w.fill(B.e2ee.keyring);
    B.e2ee.unlock({ userId: "ana", org: w.verify() });
    await until(() => !A.e2ee.locked);
    close();
  });

  it("S5: by default only the scope secrets of the org travel; `all` opts in; `false` never answers", async () => {
    for (const share of [undefined, "all", false] as const) {
      const { mk, close } = tabsOf(share === undefined ? {} : { share });
      const B = mk(true);
      B.e2ee.keyring.addUserKey(1, "x25519", new Uint8Array(32).fill(7));
      B.e2ee.keyring.addSigner("device", "classic", new Uint8Array(32).fill(9));
      const A = mk(false);
      const ok = await A.mt.requestUnlock();
      expect(ok).toBe(share !== false);
      expect(A.e2ee.keyring.userKey(1) !== undefined).toBe(share === "all");
      expect(A.e2ee.keyring.signer("device") !== undefined).toBe(share === "all");
      close();
    }
  });

  it("an unlocked tab whose app identity switched (not locked yet) hands nothing to the new identity (CodeRabbit)", async () => {
    const { mk, close } = tabsOf();
    let who = "ana";
    const B = mk(true, undefined, () => who);
    who = "eve";
    // A locked tab of eve (the same app identity B now reports).
    const A = mk(false, undefined, () => "eve");
    expect(await A.mt.requestUnlock()).toBe(false);
    expect(A.e2ee.keyring.size).toBe(0);
    void B;
    close();
  });
});

/**
 * SF2 (security re-check): lock ids instead of a Lamport clock, over a hand-scheduled channel where every message
 * waits in a queue until the test delivers it (any order: BroadcastChannel's ordering is not relied on).
 */
describe("e2eeMultiTab under out-of-order delivery (SF2)", () => {
  type Ev = { data: unknown };
  function hub() {
    const chans: Chan[] = [];
    const queue: { to: Chan; from: Chan; data: unknown; t: string }[] = [];
    class Chan {
      ls = new Set<(e: Ev) => void>();
      constructor(_name: string) {
        chans.push(this);
      }
      postMessage(m: unknown) {
        for (const c of chans) if (c !== this) queue.push({ to: c, from: this, data: structuredClone(m), t: (m as { t: string }).t });
      }
      addEventListener(_t: "message", l: (e: Ev) => void) {
        this.ls.add(l);
      }
      removeEventListener(_t: "message", l: (e: Ev) => void) {
        this.ls.delete(l);
      }
      close() {
        const i = chans.indexOf(this);
        if (i >= 0) chans.splice(i, 1);
      }
    }
    const deliver = (pred: (q: (typeof queue)[number]) => boolean) => {
      const i = queue.findIndex(pred);
      if (i < 0) throw new Error(`no such message: ${JSON.stringify(queue.map((q) => [chans.indexOf(q.from), chans.indexOf(q.to), q.t]))}`);
      const [q] = queue.splice(i, 1);
      for (const l of q!.to.ls) l({ data: q!.data });
    };
    /** Delivers everything left, in any order, until the queue stays empty. */
    const drain = async () => {
      for (let i = 0; i < 100 && queue.length; i++) {
        while (queue.length) deliver(() => true);
        await tick(5);
      }
    };
    return { Chan, queue, deliver, drain, chans };
  }
  function tabs() {
    const w = world();
    const h = hub();
    const all: { e2ee: E2eeClient; mt: E2eeMultiTab; ch: InstanceType<typeof h.Chan> }[] = [];
    const mk = (unlocked: boolean, autoUnlock = false) => {
      const e2ee = e2eeClient({ manifest });
      if (unlocked) {
        w.fill(e2ee.keyring);
        e2ee.unlock({ userId: "ana", org: w.verify() });
      }
      const before = h.chans.length;
      const mt = e2eeMultiTab(e2ee, { name: "x", identity: () => ({ userId: "ana", org: w.verify() }), autoUnlock, timeoutMs: 2000, BroadcastChannel: h.Chan as never });
      const t = { e2ee, mt, ch: h.chans[before]! };
      all.push(t);
      return t;
    };
    const unlock = (t: { e2ee: E2eeClient }) => {
      w.fill(t.e2ee.keyring);
      t.e2ee.unlock({ userId: "ana", org: w.verify() });
    };
    return { h, mk, unlock, close: () => all.forEach((t) => t.mt.close()) };
  }

  it("a reply to a new tab's hello reaching a tab before the lock it names locks that tab: the asker gets nothing", async () => {
    const { h, mk, close } = tabs();
    const A = mk(true);
    const B = mk(false);
    const C = mk(true);
    h.queue.length = 0;
    C.e2ee.lock();
    h.deliver((q) => q.t === "lock" && q.to === B.ch);
    // A new tab: B answers its hello with the lock ids it saw; that reaches A BEFORE C's lock does.
    mk(false);
    h.deliver((q) => q.t === "hello" && q.to === B.ch);
    h.deliver((q) => q.t === "locks" && q.from === B.ch && q.to === A.ch);
    // A learned of a lock it had not seen: it is that lock.
    expect(A.e2ee.locked).toBe(true);
    expect(A.e2ee.keyring.size).toBe(0);
    const got = B.mt.requestUnlock();
    await tick(5);
    await h.drain();
    expect(await got).toBe(false);
    expect([A, B, C].map((t) => t.e2ee.locked)).toEqual([true, true, true]);
    expect(B.e2ee.keyring.size).toBe(0);
    close();
  });

  it("two concurrent locks: a tab that saw only its own answers nobody who saw the other", async () => {
    const { h, mk, unlock, close } = tabs();
    const A = mk(true);
    const B = mk(false);
    const C = mk(true);
    h.queue.length = 0;
    // A and C lock at the same time (a Lamport clock gives both the same value).
    A.e2ee.lock();
    C.e2ee.lock();
    h.deliver((q) => q.t === "lock" && q.from === C.ch && q.to === B.ch);
    // The user unlocks A again before C's lock reaches it; B (which saw C's lock) asks A.
    unlock(A);
    const got = B.mt.requestUnlock();
    await tick(5);
    h.deliver((q) => q.t === "want" && q.to === A.ch);
    // A had not seen C's lock: B's want carries it, so A locks instead of answering.
    expect(A.e2ee.locked).toBe(true);
    await h.drain();
    expect(await got).toBe(false);
    expect([A, B, C].map((t) => t.e2ee.locked)).toEqual([true, true, true]);
    expect(B.e2ee.keyring.size).toBe(0);
    close();
  });

  it("a tab opened after a lock, unlocked by a tab that had not seen it yet, locks when the id reaches it", async () => {
    const { h, mk, close } = tabs();
    const A = mk(true);
    const B = mk(false);
    const C = mk(true);
    h.queue.length = 0;
    C.e2ee.lock();
    h.deliver((q) => q.t === "lock" && q.to === B.ch);
    // N opens and asks at once; its want (no lock id yet) reaches A, which has not seen C's lock: A answers.
    const N = mk(false);
    const got = N.mt.requestUnlock();
    await tick(5);
    h.deliver((q) => q.t === "want" && q.from === N.ch && q.to === A.ch);
    for (let i = 0; i < 50 && !h.queue.some((q) => q.t === "keys" && q.to === N.ch); i++) await tick(5);
    h.deliver((q) => q.t === "keys" && q.to === N.ch);
    await got;
    // Whatever N did with those keys, every tab ends locked once the messages arrive (B's reply to N's hello names
    // C's lock; A, once it gets C's lock, passes its id on).
    await h.drain();
    expect([A, B, C, N].map((t) => t.e2ee.locked)).toEqual([true, true, true, true]);
    expect(N.e2ee.keyring.size).toBe(0);
    close();
  });

  it("a stale `unlocked` (sent before a lock the receiver saw) starts no request; a fresh one does", async () => {
    const { h, mk, unlock, close } = tabs();
    const B = mk(true);
    const C = mk(true);
    const A = mk(false, true);
    await tick(5);
    h.queue.length = 0; // A's first want is dropped (its request is still pending)
    C.e2ee.lock();
    h.deliver((q) => q.t === "lock" && q.to === A.ch); // drops A's request
    // B unlocks again before C's lock reaches it: its `unlocked` misses that lock.
    unlock(B);
    h.deliver((q) => q.t === "unlocked" && q.to === A.ch);
    await tick(5);
    expect(h.queue.some((q) => q.t === "want" && q.from === A.ch)).toBe(false);
    // C's lock reaches B; a real unlock after it is asked for.
    h.deliver((q) => q.t === "lock" && q.to === B.ch);
    expect(B.e2ee.locked).toBe(true);
    unlock(B);
    h.deliver((q) => q.t === "unlocked" && q.from === B.ch && q.to === A.ch);
    await tick(5);
    expect(h.queue.some((q) => q.t === "want" && q.from === A.ch)).toBe(true);
    await h.drain();
    expect(A.e2ee.locked).toBe(false);
    close();
  });
});
