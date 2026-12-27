// KeyValuePendingStorage: a key per mutation in a store that lists its keys (`localStorage`, AsyncStorage), so tabs never
// write over each other's. In one that does not, a single key: every put/remove made while a write runs (or in the same
// microtask) goes out as one setItem of the resulting queue, in order; a failed write rejects its callers and keeps the
// stored queue.
import { describe, expect, it, vi } from "vitest";
import { KeyValuePendingStorage, MemoryPendingStorage, unsafeRef, type EmberClientOptions, type PendingMutationRecord, type PendingStorage } from "../src/index.ts";
import type { ConnectivityEvent } from "../src/connectivity.ts";
import { makeClient, messagesServer, SHARD, tick, until } from "./helpers.ts";

const rec = (mid: string): PendingMutationRecord => ({ mid, shard: "s", fn: "messages:send", args: { body: mid }, createdAt: 1 });

function store(opts: { async?: boolean; fail?: () => boolean } = {}) {
  const m = new Map<string, string>();
  const writes: string[] = [];
  const set = (k: string, v: string) => {
    if (opts.fail?.()) throw new Error("quota");
    writes.push(v);
    m.set(k, v);
  };
  const kv = opts.async
    ? { getItem: async (k: string) => m.get(k) ?? null, setItem: async (k: string, v: string) => (await new Promise((r) => setTimeout(r, 5)), set(k, v)) }
    : { getItem: (k: string) => m.get(k) ?? null, setItem: set };
  return { m, writes, kv };
}

describe("KeyValuePendingStorage, one key", () => {
  it("`has`: which of them are still there", async () => {
    const { kv } = store();
    const p = new KeyValuePendingStorage(kv);
    await p.put(rec("a"));
    await p.put(rec("b"));
    await p.remove("a");
    expect(await p.has(["a", "b"])).toEqual(["b"]);
  });

  it("a burst of puts and removes is one write, in order", async () => {
    const { writes, kv } = store();
    const p = new KeyValuePendingStorage(kv);
    await p.load();
    await Promise.all([p.put(rec("a")), p.put(rec("b")), p.put(rec("c")), p.remove("a"), p.put(rec("b"))]);
    expect(writes).toHaveLength(1);
    expect((await p.load()).map((r) => r.mid)).toEqual(["b", "c"]);
  });

  it("a record that is stored again keeps its place, as in the other storages: a restart sends the calls in the order they were made", async () => {
    const { kv } = store();
    const p = new KeyValuePendingStorage(kv);
    for (const mid of ["a", "b", "c"]) await p.put(rec(mid));
    await p.put({ ...rec("a"), identity: { subject: "ana" } } as PendingMutationRecord);
    const again = await new KeyValuePendingStorage(kv).load();
    expect(again.map((r) => [r.mid, r.identity?.subject])).toEqual([["a", "ana"], ["b", undefined], ["c", undefined]]);
  });

  it("with an async store, changes made while a write runs go out together in the next one", async () => {
    const { writes, kv } = store({ async: true });
    const p = new KeyValuePendingStorage(kv);
    const first = p.put(rec("a"));
    await new Promise((r) => setTimeout(r, 1));
    const rest = [p.put(rec("b")), p.put(rec("c")), p.remove("a")];
    await Promise.all([first, ...rest]);
    expect(writes).toHaveLength(2);
    expect((JSON.parse(writes[1]!) as PendingMutationRecord[]).map((r) => r.mid)).toEqual(["b", "c"]);
  });

  it("a failed write rejects its callers and leaves the stored queue as it was", async () => {
    let fail = false;
    const { kv } = store({ fail: () => fail });
    const p = new KeyValuePendingStorage(kv);
    await p.put(rec("a"));
    fail = true;
    const r = [p.put(rec("b")), p.remove("a")];
    for (const x of r) await expect(x).rejects.toThrow("quota");
    fail = false;
    await p.put(rec("c"));
    expect((await p.load()).map((x) => x.mid)).toEqual(["a", "c"]);
  });

  it("a load between two unawaited changes returns what was put before it, not after", async () => {
    for (const async of [false, true]) {
      const { kv, writes } = store({ async });
      const p = new KeyValuePendingStorage(kv);
      const put = p.put(rec("a"));
      const loaded = p.load();
      const removed = p.remove("a");
      expect((await loaded).map((r) => r.mid)).toEqual(["a"]);
      await Promise.all([put, removed]);
      expect((await p.load()).map((r) => r.mid)).toEqual([]);
      expect(writes).toHaveLength(2);
      // with no load in between, changes still go out as one write
      await Promise.all([p.put(rec("b")), p.put(rec("c"))]);
      expect(writes).toHaveLength(3);
    }
  });

  it("a load that starts while an earlier put is being written never replaces it (the put is not lost later)", async () => {
    const m = new Map<string, string>();
    const delay = (ms: number) => new Promise((r) => setTimeout(r, ms));
    // An async store whose reads see the state when they start, and take a while.
    const kv = {
      getItem: async (k: string) => {
        const v = m.get(k) ?? null;
        await delay(20);
        return v;
      },
      setItem: async (k: string, v: string) => {
        await delay(5);
        m.set(k, v);
      },
    };
    const p = new KeyValuePendingStorage(kv);
    const put = p.put(rec("a")); // a mutation issued while the client starts: before its load()
    await delay(21);
    const loaded = p.load();
    await put;
    expect((await loaded).map((r) => r.mid)).toEqual(["a"]);
    await p.put(rec("b"));
    expect((JSON.parse(m.get("ember:pending")!) as PendingMutationRecord[]).map((r) => r.mid)).toEqual(["a", "b"]);
  });
});

/** As `localStorage`, or (`async`) as AsyncStorage. */
function listing(opts: { async?: boolean; fail?: (key: string) => boolean } = {}) {
  const m = new Map<string, string>();
  const set = (k: string, v: string) => {
    if (opts.fail?.(k)) throw new Error("quota");
    m.set(k, v);
  };
  const wait = () => new Promise((r) => setTimeout(r, 1));
  const kv = opts.async
    ? { getItem: async (k: string) => (await wait(), m.get(k) ?? null), setItem: async (k: string, v: string) => (await wait(), set(k, v)), removeItem: async (k: string) => (await wait(), void m.delete(k)), getAllKeys: async () => (await wait(), [...m.keys()]) }
    : {
        getItem: (k: string) => m.get(k) ?? null,
        setItem: set,
        removeItem: (k: string) => void m.delete(k),
        key: (i: number) => [...m.keys()][i] ?? null,
        get length() {
          return m.size;
        },
      };
  return { m, kv };
}
const mids = (list: PendingMutationRecord[]) => list.map((r) => r.mid);

describe.each([false, true])("KeyValuePendingStorage, a key per mutation (async: %s)", (async) => {
  it("what two of them store is all there, in the order of the calls", async () => {
    const { m, kv } = listing({ async });
    const [a, b] = [new KeyValuePendingStorage(kv), new KeyValuePendingStorage(kv)];
    await Promise.all([a.load(), b.load()]);
    await a.put(rec("a1"));
    await tick(2);
    await b.put(rec("b1"));
    await tick(2);
    await Promise.all([a.put(rec("a2")), a.put({ ...rec("a1"), identity: { subject: "ana" } })]);
    expect([...m.keys()].sort()).toEqual(["ember:pending:a1", "ember:pending:a2", "ember:pending:b1"]);
    const c = new KeyValuePendingStorage(kv);
    expect((await c.load()).map((r) => [r.mid, r.identity?.subject])).toEqual([["a1", "ana"], ["b1", undefined], ["a2", undefined]]);
    // One that read them removes what it settled, and the others' stay.
    await c.remove("a1");
    expect(mids(await b.load())).toEqual(["b1", "a2"]);
    // Another app's queue under its own prefix is not read.
    expect(await new KeyValuePendingStorage(kv, "other").load()).toEqual([]);
  });

  it("a burst keeps the order of the calls, also of one that is stored again", async () => {
    const { kv } = listing({ async });
    const p = new KeyValuePendingStorage(kv);
    const names = Array.from({ length: 12 }, (_, i) => `m-${i}`);
    await Promise.all([...names.map((n) => p.put(rec(n))), p.put(rec("m-0"))]);
    expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(names);
  });

  it.each(["written", "on its way", "called while it is read"])("called before the first load (%s), it is behind all that is found, also when the clock was set back", async (when) => {
    const { kv } = listing({ async });
    const names = ["m-0", "m-1", "m-2"];
    const now = vi.spyOn(Date, "now").mockReturnValue(5_000_000);
    try {
      const before = new KeyValuePendingStorage(kv);
      await Promise.all(names.map((n) => before.put(rec(n))));
      now.mockReturnValue(1_000_000);
      const p = new KeyValuePendingStorage(kv);
      const puts: Promise<void>[] = [];
      const call = async () => void puts.push(p.put(rec("new-1")), p.put(rec("new-2")));
      if (when !== "called while it is read") await call();
      if (when === "written") await Promise.all(puts);
      const load = p.load();
      if (when === "called while it is read") await call();
      expect(mids(await load).slice(0, 3)).toEqual(names);
      await Promise.all([...puts, p.put(rec("new-3"))]);
      const all = [...names, "new-1", "new-2", "new-3"];
      expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(all);
      expect(mids(await p.load())).toEqual(all);
    } finally {
      now.mockRestore();
    }
  });

  it("the queue of a client before 0.12 is moved once, ahead of what was called since", async () => {
    const { m, kv } = listing({ async });
    m.set("ember:pending", JSON.stringify([rec("old-1"), rec("old-2")]));
    const p = new KeyValuePendingStorage(kv);
    const put = p.put(rec("new"));
    expect(mids(await p.load())).toEqual(["old-1", "old-2", "new"]);
    await put;
    expect(m.has("ember:pending")).toBe(false);
    expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(["old-1", "old-2", "new"]);
    await p.remove("old-1");
    expect(mids(await p.load())).toEqual(["old-2", "new"]);
  });

  it("with no room to move it, the older queue stays where it is", async () => {
    let full = true;
    const { m, kv } = listing({ async, fail: () => full });
    m.set("ember:pending", JSON.stringify([rec("old-1"), rec("old-2")]));
    expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(["old-1", "old-2"]);
    expect(m.has("ember:pending")).toBe(true);
    full = false;
    expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(["old-1", "old-2"]);
    expect([...m.keys()]).toEqual(["ember:pending:old-1", "ember:pending:old-2"]);
  });

  it("no room for them, loaded twice by one instance: they are all still there, `has` finds them, and one that is removed is gone", async () => {
    let full = true;
    const { m, kv } = listing({ async, fail: (k) => full && k.includes(":pending:") });
    m.set("ember:pending", JSON.stringify([rec("old-1"), rec("old-2")]));
    const p = new KeyValuePendingStorage(kv);
    for (let i = 0; i < 2; i++) expect(mids(await p.load())).toEqual(["old-1", "old-2"]);
    expect(await p.has(["old-1", "never", "old-2"])).toEqual(["old-1", "old-2"]);
    await p.remove("old-1");
    expect(await p.has(["old-1", "old-2"])).toEqual(["old-2"]);
    // Also one stored again since (its key was written then).
    full = false;
    await p.put(rec("old-2"));
    await p.remove("old-2");
    expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual([]);
    expect(m.size).toBe(0);
  });

  it("room for the first of them only: the order stays, and one that was moved and removed does not come back", async () => {
    let full = true;
    const { m, kv } = listing({ async, fail: (k) => full && /:old-[23]$/.test(k) });
    m.set("ember:pending", JSON.stringify([rec("old-1"), rec("old-2"), rec("old-3")]));
    const first = new KeyValuePendingStorage(kv);
    expect(mids(await first.load())).toEqual(["old-1", "old-2", "old-3"]);
    await first.put(rec("new"));
    const next = new KeyValuePendingStorage(kv);
    expect(mids(await next.load())).toEqual(["old-1", "old-2", "old-3", "new"]);
    await next.remove("old-1");
    full = false;
    for (let i = 0; i < 2; i++) expect(mids(await new KeyValuePendingStorage(kv).load())).toEqual(["old-2", "old-3", "new"]);
    expect(m.has("ember:pending")).toBe(false);
  });

  it("`has` only reads, one key for each it is asked of", async () => {
    const { m, kv } = listing({ async });
    const p = new KeyValuePendingStorage(kv);
    for (const x of ["a", "b", "c", "d"]) await p.put(rec(x));
    const before = [...m];
    const get = vi.spyOn(kv, "getItem");
    expect(await p.has(["b", "gone", "d"])).toEqual(["b", "d"]);
    expect(get).toHaveBeenCalledTimes(4);
    expect([...m]).toEqual(before);
  });

  it("a write that fails rejects its own caller only", async () => {
    const { kv } = listing({ async, fail: (k) => k.endsWith(":b") });
    const p = new KeyValuePendingStorage(kv);
    const [a, b, c] = await Promise.allSettled([p.put(rec("a")), p.put(rec("b")), p.put(rec("c"))]);
    expect([a!.status, b!.status, c!.status]).toEqual(["fulfilled", "rejected", "fulfilled"]);
    expect(mids(await p.load())).toEqual(["a", "c"]);
  });

  it("the last user, until a sign-out", async () => {
    const { m, kv } = listing({ async });
    const p = new KeyValuePendingStorage(kv);
    expect(await p.getLastUser()).toBeNull();
    await p.setLastUser({ subject: "ana", issuer: "i" });
    expect(await new KeyValuePendingStorage(kv).getLastUser()).toEqual({ subject: "ana", issuer: "i" });
    await p.setLastUser(null);
    expect(m.size).toBe(0);
  });
});

describe("two tabs over one `localStorage`", () => {
  const add = unsafeRef<"mutation">("notes:add");
  function setup() {
    const server = messagesServer({ ack: true, mutations: { "notes:add": (db, { body }) => db.insert("notes", { body }) } });
    const { m, kv } = listing();
    const tab = () => {
      let online = false;
      const listeners = new Set<(e: ConnectivityEvent) => void>();
      const client = makeClient(server, {
        storage: new KeyValuePendingStorage(kv),
        connectivity: { isOnline: () => online, subscribe: (f) => (listeners.add(f), () => listeners.delete(f)) },
        onError: () => {},
      });
      client.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
      return {
        client,
        network(up: boolean) {
          online = up;
          for (const f of listeners) f(up ? "online" : "offline");
        },
      };
    };
    return { server, m, tab, notes: () => server.rows(SHARD, "notes").map((r) => r.body), stored: () => [...m.keys()].filter((k) => k.includes("pending")).length, frames: (t: string) => server.open(SHARD).flatMap((s) => s.sent.filter((x) => x !== "ping" && x.t === t)) };
  }

  it("what each called with no network is there after both closed", async () => {
    const t = setup();
    const [a, b] = [t.tab(), t.tab()];
    await tick(5);
    a.client.mutation(add, { body: "of a" }).catch(() => {});
    await tick(5);
    b.client.mutation(add, { body: "of b" }).catch(() => {});
    await tick(5);
    a.client.close();
    b.client.close();
    const c = t.tab();
    c.network(true);
    await until(() => t.notes().length === 2);
    expect(t.notes()).toEqual(["of a", "of b"]);
    await until(() => !t.stored());
    c.client.close();
  });

  it("the shard is not told to forget the outcome of one that another tab may still hold", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "setInterval", "clearInterval", "Date"] });
    try {
      const t = setup();
      const a = t.tab();
      await vi.advanceTimersByTimeAsync(5);
      a.client.mutation(add, { body: "of a" }).catch(() => {});
      await vi.advanceTimersByTimeAsync(5);
      a.client.close();
      const c = t.tab();
      c.network(true);
      await vi.advanceTimersByTimeAsync(100);
      await c.client.mutation(add, { body: "of c" });
      await vi.advanceTimersByTimeAsync(60_000);
      expect(t.notes()).toEqual(["of a", "of c"]);
      const own = (t.frames("mut").at(-1) as { mid: string }).mid;
      expect(t.frames("ack").flatMap((x) => (x as { mids: string[] }).mids)).toEqual([own]);
      c.client.close();
    } finally {
      vi.useRealTimers();
    }
  });

  it("one that read another's call sends it no more once that one had its answer", async () => {
    const t = setup();
    const a = t.tab();
    await tick(5);
    const called = a.client.mutation(add, { body: "once" });
    await tick(5);
    const b = t.tab();
    await b.client.ready();
    expect(b.client.connectionState().pendingMutations).toBe(1);
    a.network(true);
    await called;
    await until(() => !t.stored());
    a.client.close();
    b.network(true);
    await until(() => !b.client.connectionState().pendingMutations);
    // Its own go on.
    await b.client.mutation(add, { body: "next" });
    expect(t.notes()).toEqual(["once", "next"]);
    expect(t.frames("mut").map((x) => (x as unknown as { args: { body: string } }).args.body)).toEqual(["next"]);
    b.client.close();
  });
});

describe("mutations of an earlier session, right before they go out", () => {
  const add = unsafeRef<"mutation">("notes:add");
  const jwt = (sub: string) => `h.${btoa(JSON.stringify({ sub, exp: 4e9 })).replace(/=+$/, "")}.s`;
  function setup(storage: PendingStorage, opts: Partial<EmberClientOptions> = {}) {
    const server = messagesServer({
      verify: (t) => ({ subject: (JSON.parse(atob(t.split(".")[1]!)) as { sub: string }).sub }),
      mutations: { "notes:add": (db, { body }) => db.insert("notes", { body }) },
    });
    const told: string[] = [];
    const errors: string[] = [];
    const open = (more: Partial<EmberClientOptions> = {}) => {
      const c = makeClient(server, { storage, onError: (e) => void errors.push(e.message), onRestoredMutationResult: (r, x) => void told.push(`${String(r.args.body)} ${x.ok ? "ok" : x.error.code}`), ...opts, ...more });
      c.subscribe(unsafeRef<"query">("messages:count"), {}, {}, () => {});
      return c;
    };
    return { server, told, errors, open, notes: () => server.rows(SHARD, "notes").map((r) => r.body), sent: () => server.history.flatMap((s) => s.sent.filter((x) => x !== "ping" && x.t === "mut")).length };
  }
  const old = (mid: string, more: Partial<PendingMutationRecord> = {}): PendingMutationRecord => ({ ...rec(mid), shard: SHARD, fn: "notes:add", ...more });
  /** One whose `has` answers when it is told to. */
  class Asked extends MemoryPendingStorage {
    asked: Array<{ mids: readonly string[]; answer: (e?: Error) => void }> = [];
    has(mids: readonly string[]) {
      return new Promise<string[]>((resolve, reject) => {
        const answer = (e?: Error) => (e ? reject(e) : resolve(mids.filter((m) => this.load().some((r) => r.mid === m))));
        this.asked.push({ mids, answer });
      });
    }
  }

  it("no room to move the older queue: they run, and are gone after", async () => {
    const { m, kv } = listing({ fail: (k) => k.includes(":pending:") });
    m.set("ember:pending", JSON.stringify([old("old-1"), old("old-2")]));
    const t = setup(new KeyValuePendingStorage(kv));
    const c = t.open();
    await until(() => t.told.length === 2);
    expect([t.told, t.notes()]).toEqual([["old-1 ok", "old-2 ok"], ["old-1", "old-2"]]);
    await until(() => ![...m.keys()].some((k) => k.includes("pending")));
    c.close();
  });

  it("the storage is read once, and asked once for each shard, on every socket", async () => {
    const { kv } = listing();
    const p = new KeyValuePendingStorage(kv);
    for (let i = 0; i < 60; i++) await p.put(old(`m${i}`, { shard: `org:${i % 3}` }));
    const [load, has, get] = [vi.spyOn(p, "load"), vi.spyOn(p, "has"), vi.spyOn(kv, "getItem")];
    const t = setup(p);
    const c = t.open();
    await until(() => t.told.length === 60);
    expect([load.mock.calls.length, has.mock.calls.length]).toEqual([1, 3]);
    // One for each to load it, one to ask of it, and a few of the client's own.
    expect(get.mock.calls.length).toBeLessThan(130);
    c.close();
  });

  it("a storage that does not know the question is not asked, nor read again", async () => {
    const p = new MemoryPendingStorage();
    p.put(old("one"));
    const load = vi.spyOn(p, "load");
    const t = setup(p);
    const c = t.open();
    await until(() => t.told.length === 1);
    expect([t.told, load.mock.calls.length]).toEqual([["one ok"], 1]);
    c.close();
  });

  it("nothing goes before the storage has answered, and then in the order of the calls", async () => {
    const p = new Asked();
    for (const mid of ["one", "two", "three"]) p.put(old(mid));
    const t = setup(p);
    const c = t.open();
    await until(() => p.asked.length);
    const four = c.mutation(add, { body: "four" });
    // (The socket is told of a user meanwhile: what waited for that looks again.)
    c.setAuth(() => jwt("ana"));
    const who = vi.fn();
    c.subscribe(unsafeRef<"query">("users:me"), {}, {}, who);
    await tick(20);
    expect(who.mock.lastCall?.[0]).toMatchObject({ value: "ana" });
    expect([t.sent(), p.asked.map((a) => a.mids)]).toEqual([0, [["one", "two", "three"]]]);
    p.remove("two");
    p.asked[0]!.answer();
    await four;
    expect([t.notes(), t.told]).toEqual([["one", "three", "four"], ["one ok", "three ok"]]);
    expect(t.errors).toEqual([]);
    c.close();
  });

  it("it cannot say: they go", async () => {
    const p = new Asked();
    p.put(old("one"));
    const t = setup(p);
    const c = t.open();
    await until(() => p.asked.length);
    p.asked[0]!.answer(new Error("busy"));
    await until(() => t.told.length === 1);
    expect(t.notes()).toEqual(["one"]);
    c.close();
  });

  it("the socket is gone when it answers: the next one asks again", async () => {
    const p = new Asked();
    p.put(old("one"));
    const t = setup(p);
    const c = t.open();
    await until(() => p.asked.length);
    t.server.dropAll();
    await until(() => p.asked.length === 2);
    p.asked[0]!.answer();
    await tick(10);
    expect(t.sent()).toBe(0);
    p.asked[1]!.answer();
    await until(() => t.told.length === 1);
    expect(t.notes()).toEqual(["one"]);
    c.close();
  });

  it("let go on an open socket, as its user signs in: one that another tab settled meanwhile is not sent", async () => {
    const p = new Asked();
    for (const mid of ["one", "two"]) p.put(old(mid, { identity: { subject: "ana" } }));
    const t = setup(p, { auth: () => null });
    const c = t.open();
    await until(() => t.server.open(SHARD).length && c.connectionState().pendingMutations === 2);
    await tick(20);
    expect([t.sent(), p.asked.length]).toEqual([0, 0]);
    p.remove("one");
    c.setAuth(() => jwt("ana"));
    await until(() => p.asked.length);
    p.asked[0]!.answer();
    await until(() => t.told.length === 1);
    expect([t.notes(), t.told, c.connectionState().pendingMutations]).toEqual([["two"], ["two ok"], 0]);
    c.close();
  });

  it("refused as its token expired, and settled by another tab before it goes again: not sent, and the next one goes on", async () => {
    const p = new Asked();
    p.put(old("one", { identity: { subject: "ana" } }));
    let minted = 0;
    const t = setup(p, { auth: async () => (await tick(10), `${jwt("ana")}${++minted}`) });
    const c = t.open();
    await until(() => p.asked.length === 1);
    t.server.expireAuth(SHARD, false);
    p.asked[0]!.answer();
    await until(() => p.asked.length === 2);
    const two = c.mutation(add, { body: "two" });
    p.remove("one");
    p.asked[1]!.answer();
    await two;
    expect([t.notes(), t.told]).toEqual([["two"], []]);
    c.close();
  });
});
