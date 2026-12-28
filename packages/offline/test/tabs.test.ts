// Multi-tab coordination, simulated: tabs are TabCoordinators sharing a FakeLocks (Web Locks) and Node's real
// BroadcastChannel; the "disk" is one MemoryBackend every leader opens. Then two EmberClients in two tabs.
import { afterEach, describe, expect, it, vi } from "vitest";
import { EmberClient, stableStringify, type LocalQueryResult, type QuerySnapshot, unsafeRef } from "@freecorps/ember-client";
import type { Doc } from "@freecorps/ember-server";
import { engineServer, offlineQueries, schema } from "./app.ts";
import { FakeLocks } from "./locks.ts";
import { MemoryBackend, memoryStorage } from "../src/index.ts";
import { RemoteStorage, serveStorage, type ServableStorage } from "../src/remote.ts";
import type { SavedNotice } from "../src/backend.ts";
import { coordinateTabs, type LockManagerLike, type TabCoordinator, type TabRole } from "../src/tabs.ts";

/** An adapter without watchQueryLocally (allowed by ServableStorage). */
const watchless = (s: ServableStorage): ServableStorage => ({
  load: () => s.load(),
  applyPatch: (u) => s.applyPatch(u),
  runQueryLocally: (r) => s.runQueryLocally(r),
  persistPending: s.persistPending,
  close: () => s.close?.(),
});

const SHARD = "org:acme";
const req = (fn: string, args: Record<string, unknown> = {}) => ({ shard: SHARD, fn, args, argsJson: stableStringify(args), identity: null });
const upd = (fn: string, args: Record<string, unknown>, value: unknown, version = 1) => ({ shard: SHARD, fn, args, argsJson: stableStringify(args), value, version });
const bodies = (x: unknown) => (x as Doc[]).map((d) => (d as any).body);
const until = (cond: () => unknown, timeout = 3000) =>
  vi.waitFor(
    () => {
      if (!cond()) throw new Error("condition not met");
    },
    { timeout, interval: 2 },
  );

describe("tabs: one leader writes, followers go through it", () => {
  const live: Array<{ tab: TabCoordinator; channel: BroadcastChannel }> = [];
  afterEach(async () => {
    for (const t of live.splice(0)) {
      await t.tab.close().catch(() => undefined);
      t.channel.close();
    }
  });

  const world = () => {
    const locks = new FakeLocks();
    const disk = new MemoryBackend(schema);
    let opened = 0;
    const name = `t-${Math.random().toString(36).slice(2)}`;
    const store = () => memoryStorage({ schema, queries: offlineQueries, backend: disk });
    const tab = (id: string, open: () => ServableStorage | Promise<ServableStorage> = store, extra: { openAttempts?: number; lifecycle?: boolean } = {}) => {
      const channel = new BroadcastChannel(`ember-offline:${name}`);
      const roles: TabRole[] = [];
      const t = coordinateTabs({
        name,
        locks: locks.forTab(id),
        channel,
        open: () => {
          opened++;
          return open();
        },
        onRoleChange: (r) => roles.push(r),
        ...extra,
      });
      live.push({ tab: t, channel });
      return { t, roles, id, kill: () => (locks.kill(id), channel.close()) };
    };
    return { tab, store, locks, opened: () => opened, name };
  };

  it("elects one leader; a follower's writes, queue and identity land in the leader's storage", async () => {
    const w = world();
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    await until(() => b.t.role === "follower");
    expect(w.opened()).toBe(1);
    expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("A");

    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "from b" });
    await b.t.load();
    const ada = { subject: "ada" };
    await b.t.applyPatch(upd("messages:list", { channel: "b" }, srv.q("messages:list", { channel: "a" })));
    await b.t.setIdentity(ada);
    // (What does not say whose it is, from before she signed in, is not hers.)
    expect((await a.t.runQueryLocally({ ...req("messages:list", { channel: "a" }), identity: ada }))!.value).toEqual([]);
    await b.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    await b.t.persistPending.setClientId("shared-client");
    await b.t.persistPending.put({ mid: "m1", shard: SHARD, fn: "messages:send", args: { big: 2n ** 62n, bytes: new Uint8Array([1, 2]) }, createdAt: 1 });
    // the leader sees all of it; so does the follower, through the leader
    expect(bodies((await a.t.runQueryLocally({ ...req("messages:list", { channel: "a" }), identity: ada }))!.value)).toEqual(["from b"]);
    expect((await b.t.runQueryLocally({ ...req("messages:search", { q: "from" }), identity: ada }))!.value).toEqual(["from b"]);
    // (Signed out, nobody reads what is hers.)
    expect(await a.t.runQueryLocally(req("messages:search", { q: "from" }))).toBeUndefined();
    expect(await a.t.persistPending.getClientId()).toBe("shared-client");
    const [pending] = await a.t.persistPending.load();
    expect(pending!.args).toEqual({ big: 2n ** 62n, bytes: new Uint8Array([1, 2]) });
    expect(await a.t.load()).toEqual({ identity: { subject: "ada" } });
    // errors cross too
    await expect(b.t.runQueryLocally({ ...req("messages:list", { channel: 1 }), identity: ada })).rejects.toThrow(/channel/);
  });

  it("asked which queued mutations are still there, a follower hears the leader's storage", async () => {
    const w = world();
    const store = (): ServableStorage => {
      const s = w.store();
      const { persistPending } = s;
      return Object.assign(s, { persistPending: { ...persistPending, has: async (mids: readonly string[]) => { const all = await persistPending.load(); return mids.filter((m) => all.some((r) => r.mid === m)); } } });
    };
    const a = w.tab("A", store);
    await until(() => a.t.role === "leader");
    const b = w.tab("B", store);
    await until(() => b.t.role === "follower");
    for (const mid of ["m1", "m2"]) await b.t.persistPending.put({ mid, shard: SHARD, fn: "messages:send", args: {}, createdAt: 1 });
    await a.t.persistPending.remove("m1");
    for (const x of [a, b]) expect(await x.t.persistPending.has!(["m1", "m2"])).toEqual(["m2"]);
  });

  it("nothing is said to be gone by a storage that cannot say", async () => {
    const w = world();
    const a = w.tab("A");
    expect(await a.t.persistPending.has!(["m1", "m2"])).toEqual(["m1", "m2"]);
  });

  it("streams watched local results to followers when any tab writes", async () => {
    const w = world();
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    await until(() => b.t.role === "follower");
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "one" });
    const seen: Array<LocalQueryResult | undefined> = [];
    b.t.watchQueryLocally(req("messages:latest", { channel: "a", n: 5 }), (r) => seen.push(r));
    await until(() => seen.length === 1);
    expect(bodies(seen[0]!.value)).toEqual([]);
    await a.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    await until(() => seen.length === 2);
    expect(bodies(seen[1]!.value)).toEqual(["one"]);
  });

  it("onSaved: every tab hears what the shared storage saved; a page served by a follower skips values already stored", async () => {
    const w = world();
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    await until(() => b.t.role === "follower");
    const heardA: SavedNotice[] = [];
    const heardB: SavedNotice[] = [];
    a.t.onSaved((n) => void heardA.push(n));
    const offB = b.t.onSaved((n) => void heardB.push(n));
    // The page in front of B (as the OPFS Worker serves the page): its calls go to B, which forwards to A.
    const pageName = `page-${w.name}`;
    const workerEnd = new BroadcastChannel(pageName);
    const pageEnd = new BroadcastChannel(pageName);
    const sent: Array<Record<string, unknown>> = [];
    const post = pageEnd.postMessage.bind(pageEnd);
    pageEnd.postMessage = (m: unknown) => (sent.push(m as Record<string, unknown>), post(m));
    const served = serveStorage(b.t, workerEnd as never);
    const page = new RemoteStorage(pageEnd as never);
    try {
      await b.t.load();
      await page.load();
      const srv = engineServer();
      srv.m("messages:send", { channel: "a", body: "one" });
      const ana = { subject: "ana" };
      const u = { ...upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 3), epoch: "E", identity: ana };
      // Another tab (the leader itself) stores the value: both tabs hear it, the follower from the leader's broadcast.
      await a.t.applyPatch(u);
      await until(() => heardA.length === 1 && heardB.length === 1);
      expect(heardB[0]!.put.map((p) => p.slice(0, 3))).toEqual([[expect.stringContaining("messages:list"), 3, "E"]]);
      // So the page, told by B, does not hand the same value over (before: it crossed to B, and B to A, for nothing).
      await until(() => (page as unknown as { savedRecs: Map<string, unknown> }).savedRecs.size === 1);
      const before = sent.filter((m) => m.k === "req").length;
      await page.applyPatch({ ...u, value: structuredClone(u.value) });
      await page.applyPatch({ ...u, version: 2 });
      expect(sent.filter((m) => m.k === "req").length).toBe(before);
      // A drop reaches them too.
      await b.t.clear();
      await until(() => heardB.some((n) => n.drop.length === 1));
      // B takes over: its notices now come from the store it opened, once each.
      a.kill();
      await until(() => b.t.role === "leader");
      const n = heardB.length;
      await b.t.applyPatch({ ...u, version: 4 });
      await until(() => heardB.length === n + 1);
      expect(heardB.at(-1)!.put[0]![1]).toBe(4);
      // The page, now served by the leader, hears its store's notices (not a channel broadcast) and skips that value.
      const recs = (page as unknown as { savedRecs: Map<string, { version: number }> }).savedRecs;
      await until(() => [...recs.values()].some((r) => r.version === 4));
      const beforeLead = sent.filter((m) => m.k === "req").length;
      await page.applyPatch({ ...u, version: 4 });
      expect(sent.filter((m) => m.k === "req").length).toBe(beforeLead);
      offB();
      await b.t.applyPatch({ ...u, version: 5 });
      await b.t.flush();
      expect(heardB.length).toBe(n + 1);
    } finally {
      served.stop();
      page.close();
      workerEnd.close();
      pageEnd.close();
    }
  });

  it("hands over when the leader dies: the next tab opens the storage, in-flight calls and watches follow", async () => {
    const w = world();
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    const c = w.tab("C");
    await until(() => b.t.role === "follower" && c.t.role === "follower");
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "before" });
    await b.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    const seen: Array<LocalQueryResult | undefined> = [];
    c.t.watchQueryLocally(req("messages:list", { channel: "a" }), (r) => seen.push(r));
    await until(() => seen.length === 1);

    a.kill(); // crash: no close(), the lock is just gone
    srv.m("messages:send", { channel: "a", body: "after" });
    // sent while nobody leads: answered by the next leader
    const write = b.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 2));
    await until(() => b.t.role === "leader");
    await write;
    expect(w.opened()).toBe(2);
    await until(() => seen.length === 2);
    expect(bodies(seen[1]!.value)).toEqual(["before", "after"]);
    expect(bodies((await c.t.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["before", "after"]);

    // a graceful close hands over too
    await b.t.close();
    await until(() => c.t.role === "leader");
    expect(bodies((await c.t.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["before", "after"]);
  });

  it("a storage without watchQueryLocally: watches get one-shot results in the leader as in followers", async () => {
    const w = world();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "one" });
    const a = w.tab("A", () => watchless(w.store()));
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    await until(() => b.t.role === "follower");
    await a.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    const seenA: Array<LocalQueryResult | undefined> = [];
    const seenB: Array<LocalQueryResult | undefined> = [];
    const errors: Error[] = [];
    a.t.watchQueryLocally(req("messages:list", { channel: "a" }), (r) => seenA.push(r), (e) => errors.push(e));
    b.t.watchQueryLocally(req("messages:list", { channel: "a" }), (r) => seenB.push(r), (e) => errors.push(e));
    await until(() => seenA.length === 1 && seenB.length === 1);
    expect(errors).toEqual([]);
    expect(bodies(seenA[0]!.value)).toEqual(["one"]);
    expect(bodies(seenB[0]!.value)).toEqual(["one"]);
  });

  it("closes every storage it opened whose load failed before retrying (no leaked handles)", async () => {
    const w = world();
    let attempts = 0;
    let closedFailed = 0;
    const a = w.tab("A", () => {
      const s = w.store();
      if (++attempts > 2) return s;
      return { ...watchless(s), load: () => Promise.reject(new Error("handles still taken")), close: () => void closedFailed++ };
    });
    await until(() => a.t.role === "leader");
    expect(attempts).toBe(3);
    expect(closedFailed).toBe(2);
  });

  it("a tab that fails to open the storage hands the lock on, follows the next leader, and queues again", async () => {
    const w = world();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "one" });
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    let bCanOpen = false;
    const b = w.tab(
      "B",
      () => {
        if (!bCanOpen) throw new Error("OPFS: access handles are taken");
        return w.store();
      },
      { openAttempts: 2 },
    );
    await until(() => b.t.role === "follower");
    const c = w.tab("C");
    await until(() => c.t.role === "follower");
    await b.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    const seen: Array<LocalQueryResult | undefined> = [];
    const errors: Error[] = [];
    b.t.watchQueryLocally(req("messages:list", { channel: "a" }), (r) => seen.push(r), (e) => errors.push(e));
    await until(() => seen.length === 1);

    // A dies; B is next in the queue and cannot open: a call it sent meanwhile fails (no leader to wait for)
    a.kill();
    const during = b.t.runQueryLocally(req("messages:list", { channel: "a" })).then(
      () => null,
      (e: Error) => e.message,
    );
    await until(() => b.roles.includes("failed"));
    expect(await during).toBe("OPFS: access handles are taken");
    expect(errors.map((e) => e.message)).toEqual(["OPFS: access handles are taken"]);

    // C gets the lock, opens, announces: B follows it — its watch comes back, its calls work again
    await until(() => c.t.role === "leader");
    await until(() => b.t.role === "follower");
    await until(() => seen.length === 2);
    expect(bodies(seen[1]!.value)).toEqual(["one"]);
    expect(bodies((await b.t.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["one"]);
    srv.m("messages:send", { channel: "a", body: "two" });
    await b.t.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 2));
    await until(() => seen.length === 3);
    expect(bodies(seen[2]!.value)).toEqual(["one", "two"]);

    // B queued for the lock again: when C leaves it tries once more, and now leads
    bCanOpen = true;
    await c.t.close();
    await until(() => b.t.role === "leader");
    expect(bodies((await b.t.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["one", "two"]);
    expect(b.roles).toEqual(["follower", "failed", "follower", "leader"]);
  });

  it("a lone tab that cannot open fails its calls at once, and follows a tab that opens later", async () => {
    const w = world();
    const a = w.tab(
      "A",
      () => {
        throw new Error("no OPFS");
      },
      { openAttempts: 1 },
    );
    await until(() => a.t.role === "failed");
    await expect(a.t.load()).rejects.toThrow("no OPFS");
    const seen: Array<LocalQueryResult | undefined> = [];
    const errors: Error[] = [];
    a.t.watchQueryLocally(req("messages:list", { channel: "a" }), (r) => seen.push(r), (e) => errors.push(e));
    await until(() => errors.length === 1);
    // nobody retries in a loop: the lock is free
    expect(w.locks.holder(`ember-offline:${w.name}`)).toBeUndefined();

    const d = w.tab("D");
    await until(() => d.t.role === "leader");
    await until(() => a.t.role === "follower");
    await until(() => seen.length === 1);
    expect(await a.t.load()).toEqual({ identity: null });
  });

  /** A page's `document` and `window` as EventTargets: `freeze`/`resume`, `pagehide`/`pageshow`. */
  async function withPage(run: (page: { doc: EventTarget; win: EventTarget }) => Promise<void>) {
    const g = globalThis as unknown as Record<string, unknown>;
    const doc = new EventTarget();
    const win = new EventTarget();
    const saved = { document: g.document, add: g.addEventListener, remove: g.removeEventListener };
    g.document = doc;
    g.addEventListener = win.addEventListener.bind(win);
    g.removeEventListener = win.removeEventListener.bind(win);
    try {
      await run({ doc, win });
    } finally {
      g.document = saved.document;
      g.addEventListener = saved.add;
      g.removeEventListener = saved.remove;
    }
  }
  const pageEvent = (type: string, persisted: boolean) => Object.assign(new Event(type), { persisted });

  it("a frozen leader closes its storage and hands the lock on; back, it follows, and leads again when the lead is free", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      let closed = 0;
      const counted = () => {
        const s = w.store();
        const close = s.close.bind(s);
        s.close = () => (closed++, close());
        return s;
      };
      const a = w.tab("A", counted, { lifecycle: true });
      await until(() => a.t.role === "leader");
      const b = w.tab("B", w.store, { lifecycle: false });
      await until(() => b.t.role === "follower");
      const srv = engineServer();
      srv.m("messages:send", { channel: "f", body: "kept" });
      await a.t.applyPatch(upd("messages:list", { channel: "f" }, srv.q("messages:list", { channel: "f" })));

      doc.dispatchEvent(new Event("freeze"));
      // Flushed and closed (OPFS handles released) before the lock goes: the next tab opens the same data.
      await until(() => b.t.role === "leader");
      expect(closed).toBe(1);
      expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("B");
      expect(a.t.role).toBe("follower");
      expect(bodies((await b.t.runQueryLocally(req("messages:list", { channel: "f" })))!.value)).toEqual(["kept"]);

      doc.dispatchEvent(new Event("resume"));
      // Its calls go to the leader now.
      expect(bodies((await a.t.runQueryLocally(req("messages:list", { channel: "f" })))!.value)).toEqual(["kept"]);
      expect(a.t.role).toBe("follower");
      await b.t.close();
      await until(() => a.t.role === "leader");
      expect(w.opened()).toBe(3);
    });
  });

  it("pagehide: only a page going into the back/forward cache (persisted) steps down; pageshow asks for the lead again", async () => {
    await withPage(async ({ win }) => {
      const w = world();
      const a = w.tab("A", w.store, { lifecycle: true });
      await until(() => a.t.role === "leader");
      win.dispatchEvent(pageEvent("pagehide", false));
      await new Promise((r) => setTimeout(r, 10));
      expect(a.t.role).toBe("leader");
      win.dispatchEvent(pageEvent("pagehide", true));
      await until(() => w.locks.holder(`ember-offline:${w.name}`) === undefined);
      expect(a.t.role).toBe("follower");
      win.dispatchEvent(pageEvent("pageshow", true));
      // Nobody else leads: it takes the lead (and opens the storage) again.
      await until(() => a.t.role === "leader");
      expect(w.opened()).toBe(2);
    });
  });

  it("a frozen follower leaves the lock queue: the lead it would have got goes to a tab that runs", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      const a = w.tab("A", w.store, { lifecycle: false });
      await until(() => a.t.role === "leader");
      const b = w.tab("B", w.store, { lifecycle: true });
      await until(() => b.t.role === "follower");
      doc.dispatchEvent(new Event("freeze"));
      await new Promise((r) => setTimeout(r, 5));
      const c = w.tab("C", w.store, { lifecycle: false });
      await until(() => c.t.role === "follower");
      await a.t.close();
      // B was first in the queue, but it is frozen: C leads.
      await until(() => c.t.role === "leader");
      expect(b.t.role).toBe("follower");
      doc.dispatchEvent(new Event("resume"));
      await new Promise((r) => setTimeout(r, 10));
      expect(b.t.role).toBe("follower");
      await c.t.close();
      await until(() => b.t.role === "leader");
    });
  });

  it("freeze and resume while taking over: a late 'lock taken' answer (taken by this tab) does not demote the new leader", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      // A's `ifAvailable` answers that the lock is taken arrive only once `late` opens (delivery order is the browser's).
      const base = w.locks.forTab("A");
      let late: Promise<void> | null = null;
      let deliverLate!: () => void;
      const locks: LockManagerLike = {
        request: ((name: string, a: unknown, b?: unknown) => {
          if (typeof a === "function") return base.request(name, a as (l: unknown) => unknown);
          const opts = a as { ifAvailable?: boolean; signal?: AbortSignal };
          const cb = b as (l: unknown) => unknown;
          const gate = late;
          if (!opts.ifAvailable || !gate) return base.request(name, opts, cb);
          return base.request(name, opts, (lock) => (lock ? cb(lock) : gate.then(() => cb(null))));
        }) as LockManagerLike["request"],
      };
      let opening!: (s: ServableStorage) => void;
      const channel = new BroadcastChannel(`ember-offline:${w.name}`);
      const roles: TabRole[] = [];
      const t = coordinateTabs({
        name: w.name,
        locks,
        channel,
        open: () => new Promise<ServableStorage>((r) => (opening = r)),
        onRoleChange: (r) => roles.push(r),
        lifecycle: true,
      });
      live.push({ tab: t, channel });
      await until(() => opening !== undefined);
      late = new Promise<void>((r) => (deliverLate = r));
      // Frozen and back while the storage is still opening: the resume asks for the lead, which this tab holds.
      doc.dispatchEvent(new Event("freeze"));
      doc.dispatchEvent(new Event("resume"));
      opening(w.store());
      await until(() => t.role === "leader");
      deliverLate();
      await new Promise((r) => setTimeout(r, 10));
      expect(t.role).toBe("leader");
      expect(roles.at(-1)).toBe("leader");
      expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("A");
    });
  });

  it("resumed while a frozen takeover closes what it opened: the tab queues again once that lock goes, and leads", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      let opening!: (s: ServableStorage) => void;
      let finishClose!: () => void;
      const closing = new Promise<void>((r) => (finishClose = r));
      let closeStarted!: () => void;
      const started = new Promise<void>((r) => (closeStarted = r));
      let opens = 0;
      const open = (): Promise<ServableStorage> | ServableStorage => {
        if (opens++ > 0) return w.store();
        return new Promise<ServableStorage>((r) => (opening = r));
      };
      const a = w.tab("A", open, { lifecycle: true });
      await until(() => opening !== undefined);
      // Frozen while the storage opens: the takeover closes what it opened (slowly) and gives the lock up.
      doc.dispatchEvent(new Event("freeze"));
      const s = w.store();
      const close = s.close.bind(s);
      s.close = async () => {
        closeStarted();
        await closing;
        return close();
      };
      opening(s);
      await started;
      // Back while that close runs: the lock is still this tab's own (held by the retiring takeover).
      doc.dispatchEvent(new Event("resume"));
      await new Promise((r) => setTimeout(r, 10));
      expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("A");
      finishClose();
      await until(() => a.t.role === "leader");
      expect(opens).toBe(2);
      expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("A");
    });
  });

  it("a tab that failed to open keeps failing its calls at once across a freeze and resume", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      let tries = 0;
      const a = w.tab(
        "A",
        () => {
          // The first open fails; after the resume the open hangs (nothing announces a leader meanwhile).
          if (tries++ === 0) throw new Error("no OPFS");
          return new Promise<ServableStorage>(() => {});
        },
        { openAttempts: 1, lifecycle: true },
      );
      await until(() => a.t.role === "failed");
      doc.dispatchEvent(new Event("freeze"));
      doc.dispatchEvent(new Event("resume"));
      await until(() => tries === 2);
      await expect(a.t.load()).rejects.toThrow("no OPFS");
    });
  });

  it("close() during a step-down lets go of the lock only after the storage closed", async () => {
    await withPage(async ({ doc }) => {
      const w = world();
      let finishClose!: () => void;
      const closing = new Promise<void>((r) => (finishClose = r));
      let closeStarted!: () => void;
      const started = new Promise<void>((r) => (closeStarted = r));
      const slow = () => {
        const s = w.store();
        const close = s.close.bind(s);
        s.close = async () => {
          closeStarted();
          await closing;
          return close();
        };
        return s;
      };
      const a = w.tab("A", slow, { lifecycle: true });
      await until(() => a.t.role === "leader");
      doc.dispatchEvent(new Event("freeze"));
      const closed = a.t.close();
      // The step-down reached the storage's close (still under way): the lock is still this tab's.
      await started;
      expect(w.locks.holder(`ember-offline:${w.name}`)).toBe("A");
      finishClose();
      await closed;
      await until(() => w.locks.holder(`ember-offline:${w.name}`) === undefined);
    });
  });

  it("close() while taking over: the storage opened meanwhile is closed and the lock goes to the next tab", async () => {
    const w = world();
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    let release!: (s: ServableStorage) => void;
    let closedLate = 0;
    const b = w.tab("B", () => new Promise<ServableStorage>((r) => (release = r)));
    await until(() => b.t.role === "follower");
    const c = w.tab("C");
    await until(() => c.t.role === "follower");
    a.kill();
    await until(() => release !== undefined);
    const closing = b.t.close();
    const s = w.store();
    release({ ...watchless(s), close: () => void closedLate++ });
    await closing;
    await until(() => c.t.role === "leader");
    expect(closedLate).toBe(1);
  });

  it("two EmberClients in two tabs: the offline tab's subscription follows the online tab's server values", async () => {
    const w = world();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "first" });
    const a = w.tab("A");
    await until(() => a.t.role === "leader");
    const b = w.tab("B");
    const client = (storage: TabCoordinator, online: boolean) =>
      new EmberClient({
        url: "https://ember.test",
        WebSocket: srv.fake.WebSocket,
        fetch: srv.fake.fetch,
        connectivity: { isOnline: () => online, subscribe: () => () => {} },
        defaultShard: SHARD,
        heartbeat: false,
        storage,
      });
    const ca = client(a.t, true);
    const cb = client(b.t, false);
    const seen: QuerySnapshot<Doc[]>[] = [];
    cb.subscribe(unsafeRef("messages:latest"), { channel: "a", n: 3 }, {}, (s: QuerySnapshot<any>) => seen.push(s));
    ca.subscribe(unsafeRef("messages:list"), { channel: "a" }, {}, () => {});
    await until(() => bodies(seen.at(-1)?.value ?? []).length === 1);
    await ca.mutation(unsafeRef("messages:send"), { channel: "a", body: "second" });
    await until(() => bodies(seen.at(-1)?.value ?? []).length === 2);
    expect(seen.at(-1)).toMatchObject({ source: "local" });
    expect(bodies(seen.at(-1)!.value)).toEqual(["second", "first"]);
    // both tabs share the client id (dedup spans tabs) and the pending queue
    expect(ca.clientId).toBe(cb.clientId);
    ca.close();
    cb.close();
  });
});
