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
import { api, client, manifest, server, until, world, type Msg } from "./client-world.ts";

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
    expect(b.e2ee.keyring.size).toBe(a.e2ee.keyring.size);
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
});
