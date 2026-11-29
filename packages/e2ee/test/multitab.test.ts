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
