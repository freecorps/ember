// KeyValuePendingStorage: a key per mutation in a store that lists its keys (`localStorage`, AsyncStorage), so tabs never
// write over each other's. In one that does not, a single key: every put/remove made while a write runs (or in the same
// microtask) goes out as one setItem of the resulting queue, in order; a failed write rejects its callers and keeps the
// stored queue.
import { describe, expect, it, vi } from "vitest";
import { KeyValuePendingStorage, unsafeRef, type PendingMutationRecord } from "../src/index.ts";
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
