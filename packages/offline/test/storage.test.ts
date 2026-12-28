import { afterEach, describe, expect, it } from "vitest";
import { stableStringify, type PendingMutationRecord } from "@freecorps/ember-client";
import { defineSchema, defineTable, makeConvexId, seededRandom, v, type Doc } from "@freecorps/ember-server";
import { engineServer, offlineQueries, schema } from "./app.ts";
import { backend, BACKENDS } from "./backends.ts";
import { MemoryBackend, memoryStorage, type OfflineStore } from "../src/index.ts";
import { NeedData, type OfflineBackend } from "../src/backend.ts";

const SHARD = "org:acme";
const req = (fn: string, args: Record<string, unknown> = {}, shard = SHARD) => ({ shard, fn, args, argsJson: stableStringify(args), identity: null });
const upd = (fn: string, args: Record<string, unknown>, value: unknown, version = 1, shard = SHARD) => ({ shard, fn, args, argsJson: stableStringify(args), value, version });
const bodies = (x: unknown) => (x as Doc[]).map((d) => (d as any).body);

describe.each(BACKENDS)("offline storage: %s", (kind) => {
  const cleanups: Array<() => void> = [];
  const open: OfflineStore[] = [];
  afterEach(async () => {
    for (const s of open.splice(0)) await s.close().catch(() => undefined);
    for (const c of cleanups.splice(0)) c();
  });
  const setup = () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const make = (o: Partial<Parameters<typeof b.make>[0]> = {}) => {
      const s = b.make({ schema, queries: offlineQueries, ...o });
      open.push(s);
      return s;
    };
    return { make };
  };

  it("replicates query results, survives a reload, and runs the same queries locally (search included)", async () => {
    const srv = engineServer();
    for (const [channel, body] of [["a", "Ação rápida"], ["a", "acao lenta"], ["a", "nada"], ["b", "outra ação"]]) srv.m("messages:send", { channel, body });
    const { make } = setup();
    const s1 = make();
    await s1.load();
    await s1.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    await s1.applyPatch(upd("messages:list", { channel: "b" }, srv.q("messages:list", { channel: "b" })));
    await s1.applyPatch(upd("messages:count", {}, srv.q("messages:count")));
    await s1.close();
    open.splice(open.indexOf(s1), 1);

    const s2 = make();
    await s2.load();
    // registered: computed locally from replicated rows, identical to the server
    expect(await s2.runQueryLocally(req("messages:list", { channel: "a" }))).toEqual({ value: srv.q("messages:list", { channel: "a" }), source: "local" });
    expect(await s2.runQueryLocally(req("messages:latest", { channel: "a", n: 2 }))).toEqual({ value: srv.q("messages:latest", { channel: "a", n: 2 }), source: "local" });
    // never subscribed, still answerable: search over every replicated row, accent-insensitive
    const local = (await s2.runQueryLocally(req("messages:search", { q: "acao" })))!;
    expect(local.source).toBe("local");
    expect([...(local.value as string[])].sort()).toEqual([...(srv.q("messages:search", { q: "acao" }) as string[])].sort());
    expect((local.value as string[]).sort()).toEqual(["Ação rápida", "acao lenta", "outra ação"]);
    if (kind === "sqlite" || kind === "expo-sqlite" || kind === "sqlite-wasm") expect(local.value).toEqual(srv.q("messages:search", { q: "acao" })); // FTS5: same bm25 order
    expect((await s2.runQueryLocally(req("messages:search", { q: "RAP" })))!.value).toEqual(["Ação rápida"]);
    // not registered: the cached server value
    expect(await s2.runQueryLocally(req("messages:count"))).toEqual({ value: 4, source: "cache" });
    expect(await s2.runQueryLocally(req("messages:count", {}, "org:other"))).toBeUndefined();
    // another shard has its own replica
    expect((await s2.runQueryLocally(req("messages:list", { channel: "a" }, "org:other")))!.value).toEqual([]);
  });

  /** Counts the backend's commits and can fail the next ones. */
  const instrument = (s: OfflineStore) => {
    const be = (s as unknown as { backend: OfflineBackend }).backend;
    const commit = be.commit.bind(be);
    const io = { commits: 0, fail: 0 };
    be.commit = (shard, c) => {
      if (io.fail > 0) {
        io.fail--;
        throw new Error("disk full");
      }
      io.commits++;
      return commit(shard, c);
    };
    return io;
  };
  const ana = { subject: "ana" };
  const at = (fn: string, args: Record<string, unknown>, value: unknown, version = 4, identity: { subject: string } = ana) => ({
    ...upd(fn, args, value, version),
    epoch: "E1",
    identity,
  });
  const local = async (store: OfflineStore, fn: string, args: Record<string, unknown> = {}, identity = ana) =>
    (await store.runQueryLocally({ ...req(fn, args), identity }))!.value;

  it("the same value at the same version for the same identity is not written again (another tab did), after a reload too", async () => {
    const srv = engineServer();
    // Enough rows that the second value is appended to the record's log (its fingerprint is replayed on reload).
    for (let i = 0; i < 6; i++) srv.m("messages:send", { channel: "a", body: `m${i}` });
    const v1 = srv.q("messages:list", { channel: "a" });
    srv.m("messages:send", { channel: "a", body: "bye" });
    const v2 = srv.q("messages:list", { channel: "a" });
    const { make } = setup();
    const s = make();
    await s.load();
    const io = instrument(s);
    await s.applyPatch(at("messages:list", { channel: "a" }, v1, 3));
    await s.applyPatch(at("messages:list", { channel: "a" }, v2));
    await s.applyPatch(at("messages:count", {}, 7));
    expect(io.commits).toBe(3);
    // Each tab persists its own copy of what it received: the same version, identity and value is one write.
    await s.applyPatch(at("messages:list", { channel: "a" }, structuredClone(v2)));
    await s.applyPatch(at("messages:count", {}, 7));
    expect(io.commits).toBe(3);
    // Another identity at the same version is its own value (and the rows of the user before go first).
    await s.applyPatch(at("messages:list", { channel: "a" }, [], 4, { subject: "bob" }));
    expect(io.commits).toBe(5);
    expect(await local(s, "messages:list", { channel: "a" }, { subject: "bob" })).toEqual([]);
    await s.applyPatch(at("messages:list", { channel: "a" }, structuredClone(v2)));
    await s.applyPatch(at("messages:count", {}, 7));
    await s.close();
    const s2 = make();
    await s2.load();
    const io2 = instrument(s2);
    await s2.applyPatch(at("messages:list", { channel: "a" }, structuredClone(v2)));
    await s2.applyPatch(at("messages:count", {}, 7));
    expect(io2.commits).toBe(0);
    expect(bodies(await local(s2, "messages:list", { channel: "a" }))).toEqual(bodies(v2));
  });

  it("a value that changes at the same version (re-evaluated without a commit) replaces the stored one, after a reload too", async () => {
    const srv = engineServer();
    for (let i = 0; i < 6; i++) srv.m("messages:send", { channel: "a", body: `m${i}` });
    const v1 = srv.q("messages:list", { channel: "a" }) as Doc[];
    const { make } = setup();
    const s = make();
    await s.load();
    await s.applyPatch(at("messages:list", { channel: "a" }, v1));
    await s.applyPatch(at("messages:count", {}, 1));
    // A debounced search re-run, an index that became ready: the same version, another value.
    await s.applyPatch(at("messages:count", {}, 7));
    await s.applyPatch(at("messages:list", { channel: "a" }, v1.slice(1)));
    expect(await local(s, "messages:count")).toBe(7); // the stored body (a cache-only query)
    expect(bodies(await local(s, "messages:list", { channel: "a" }))).toEqual(bodies(v1.slice(1))); // the replicated rows
    await s.close();
    const s2 = make();
    await s2.load();
    expect(await local(s2, "messages:count")).toBe(7);
    expect(bodies(await local(s2, "messages:list", { channel: "a" }))).toEqual(bodies(v1.slice(1)));
    // A new subscription's first value against the stored one it resumed from: another value at that version is
    // written (the client cannot tell it changed; the store's fingerprint does).
    await s2.applyPatch(at("messages:count", {}, 9));
    await s2.applyPatch(at("messages:list", { channel: "a" }, v1.slice(2)));
    expect(await local(s2, "messages:count")).toBe(9);
    expect(bodies(await local(s2, "messages:list", { channel: "a" }))).toEqual(bodies(v1.slice(2)));
    await s2.close();
    const s3 = make();
    await s3.load();
    expect(await local(s3, "messages:count")).toBe(9);
    expect(bodies(await local(s3, "messages:list", { channel: "a" }))).toEqual(bodies(v1.slice(2)));
  });

  it("a value whose write failed is written when retried at the same version", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hello" });
    const v1 = srv.q("messages:list", { channel: "a" });
    const { make } = setup();
    const s = make();
    await s.load();
    const io = instrument(s);
    await s.applyPatch(at("messages:list", { channel: "a" }, v1));
    await s.applyPatch(at("messages:count", {}, 1));
    io.fail = 2;
    await expect(s.applyPatch(at("messages:count", {}, 7))).rejects.toThrow("disk full");
    await expect(s.applyPatch(at("messages:list", { channel: "a" }, []))).rejects.toThrow("disk full");
    // The retry of the same value (the client already handed it over once): written.
    await s.applyPatch(at("messages:count", {}, 7));
    await s.applyPatch(at("messages:list", { channel: "a" }, []));
    expect(await local(s, "messages:count")).toBe(7);
    expect(await local(s, "messages:list", { channel: "a" })).toEqual([]);
    await s.close();
    const s2 = make();
    await s2.load();
    expect(await local(s2, "messages:count")).toBe(7);
    expect(await local(s2, "messages:list", { channel: "a" })).toEqual([]);
  });

  it("never goes back to an older value of the same shard epoch, after a reload too; a new epoch (restore) wins", async () => {
    const srv = engineServer();
    // Enough rows that the next value is appended to the record's log (the reload replays its version and epoch).
    for (let i = 0; i < 6; i++) srv.m("messages:send", { channel: "a", body: i ? `m${i}` : "hello" });
    const v1 = srv.q("messages:list", { channel: "a" });
    srv.m("messages:send", { channel: "a", body: "bye" });
    const v3 = srv.q("messages:list", { channel: "a" });
    const at = (value: unknown, version: number, epoch: string) => ({ ...upd("messages:list", { channel: "a" }, value, version), epoch });
    // "hello" alone stands for v1, "hello" + "bye" for v3.
    const list = async (s: OfflineStore) => {
      const b = bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value);
      return [b[0], ...(b.includes("bye") ? ["bye"] : [])];
    };
    const { make } = setup();
    const s1 = make();
    await s1.load();
    await s1.applyPatch(at(v1, 1, "E1"));
    await s1.applyPatch(at(v3, 3, "E1")); // appended to the record's log
    // A slower tab (or a call resent after a leader handover) delivers version 2 after 3.
    await s1.applyPatch(at(v1, 2, "E1"));
    expect(await list(s1)).toEqual(["hello", "bye"]);
    await s1.close();

    const s2 = make();
    await s2.load();
    await s2.applyPatch(at(v1, 2, "E1"));
    expect(await list(s2)).toEqual(["hello", "bye"]);
    // The same version again is taken (e.g. re-evaluated after sign-out with no commit in between).
    await s2.applyPatch(at(v1, 3, "E1"));
    expect(await list(s2)).toEqual(["hello"]);
    // A restore starts a new epoch and reuses versions: its value wins although its version is lower.
    await s2.applyPatch(at(v3, 1, "E2"));
    expect(await list(s2)).toEqual(["hello", "bye"]);
    await s2.applyPatch(at(v1, 0, "E2"));
    expect(await list(s2)).toEqual(["hello", "bye"]);
    // Unknown epoch (an adapter fed without it): taken as it comes.
    await s2.applyPatch(upd("messages:list", { channel: "a" }, v1, 0));
    expect(await list(s2)).toEqual(["hello"]);
  });

  it("deletes a row when no stored result owns it any more", async () => {
    const srv = engineServer();
    const id1 = srv.m("messages:send", { channel: "a", body: "one" });
    srv.m("messages:send", { channel: "a", body: "two" });
    const { make } = setup();
    const s = make();
    await s.load();
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    await s.applyPatch(upd("messages:latest", { channel: "a", n: 1 }, srv.q("messages:latest", { channel: "a", n: 1 })));
    // edited on the server: both owners see the new body
    srv.m("messages:edit", { id: id1, body: "uno" });
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 2));
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["uno", "two"]);
    expect((await s.runQueryLocally(req("messages:search", { q: "one" })))!.value).toEqual([]);
    // deleted on the server: gone from list; `latest` (n=1) never owned it
    srv.m("messages:remove", { id: id1 });
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 3));
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["two"]);
    // `two` is still owned by `latest` after `list` changes channel contents away from it
    await s.applyPatch(upd("messages:list", { channel: "a" }, [], 4));
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["two"]);
    await s.applyPatch(upd("messages:latest", { channel: "a", n: 1 }, [], 5));
    expect((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual([]);
  });

  it("replicates imported (Convex id) documents with the shard's map; without it they are not replicated", async () => {
    const rnd = seededRandom(11);
    const imported = [0, 1].map((i) => ({ _id: makeConvexId(10001, rnd), _creationTime: 1000 + i, channel: "a", body: `imported ${i}` }));
    const foreignIds = { convex: { "10001": "messages" } };
    const { make } = setup();
    const s1 = make({ foreignIds });
    await s1.load();
    await s1.applyPatch(upd("messages:list", { channel: "a" }, imported));
    await s1.close();
    open.splice(open.indexOf(s1), 1);
    // After a reload the rows are read back by id (`readRows`), and local runs see them.
    const s2 = make({ foreignIds });
    await s2.load();
    expect(await s2.runQueryLocally(req("messages:list", { channel: "a" }))).toEqual({ value: imported, source: "local" });
    expect(await s2.runQueryLocally(req("messages:one", { id: imported[1]!._id }))).toEqual({ value: imported[1], source: "local" });
    // Gone from the value on the server: the row is deleted from the replica (`apply`), not left behind.
    await s2.applyPatch(upd("messages:list", { channel: "a" }, [imported[0]], 2));
    expect(await s2.runQueryLocally(req("messages:one", { id: imported[1]!._id }))).toEqual({ value: null, source: "local" });
    await s2.applyPatch(upd("messages:list", { channel: "a" }, [], 3));
    expect(await s2.runQueryLocally(req("messages:list", { channel: "a" }))).toEqual({ value: [], source: "local" });

    // Without the map: not replicated (their table is unknown here), so local runs do not see them.
    const { make: make2 } = setup();
    const s3 = make2();
    await s3.load();
    await s3.applyPatch(upd("messages:list", { channel: "a" }, imported));
    await s3.close();
    open.splice(open.indexOf(s3), 1);
    const s4 = make2();
    await s4.load();
    expect((await s4.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual([]);
    expect(await s4.runQueryLocally(req("messages:one", { id: imported[0]!._id }))).toEqual({ value: null, source: "local" });
  });

  it("keeps the client id, the pending queue (in order) and the identity across reloads", async () => {
    const { make } = setup();
    const s1 = make();
    expect(await s1.load()).toEqual({ identity: null });
    const p = s1.persistPending;
    expect(await p.getClientId()).toBeNull();
    await p.setClientId("client-1");
    const rec = (mid: string, body: string): PendingMutationRecord => ({ mid, shard: SHARD, fn: "messages:send", args: { channel: "a", body, n: 2n ** 60n }, createdAt: 1 });
    await p.put(rec("m1", "first"));
    await p.put(rec("m2", "second"));
    await p.put(rec("m3", "third"));
    await p.put(rec("m1", "first, edited"));
    await p.remove("m2");
    await s1.setIdentity({ subject: "ada", issuer: "me" });
    await s1.close();
    open.splice(open.indexOf(s1), 1);

    const s2 = make();
    expect(await s2.load()).toEqual({ identity: { subject: "ada", issuer: "me" } });
    expect(await s2.persistPending.getClientId()).toBe("client-1");
    const loaded = await s2.persistPending.load();
    expect(loaded.map((r) => [r.mid, r.args.body])).toEqual([["m1", "first, edited"], ["m3", "third"]]);
    expect(loaded[0]!.args.n).toBe(2n ** 60n);
    // local queries run as the stored identity
    expect((await s2.runQueryLocally({ ...req("messages:mine"), identity: { subject: "ada" } }))!.value).toBe("ada");
  });

  it("says which queued mutations are still there, where another tab may have settled them", async () => {
    const { make } = setup();
    const s = make();
    await s.load();
    const p = s.persistPending;
    if (kind === "memory" || kind === "tinybase") return void expect(p.has).toBeUndefined();
    for (const mid of ["m1", "m2", "m3"]) await p.put({ mid, shard: SHARD, fn: "messages:send", args: {}, createdAt: 1 });
    void p.remove("m2");
    expect(await p.has!(["m3", "never", "m2", "m1"])).toEqual(["m3", "m1"]);
    expect(await p.has!([])).toEqual([]);
    expect((await p.load()).map((r) => r.mid)).toEqual(["m1", "m3"]);
  });

  it("evicts the least recently refreshed results and drops expired ones on load", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "in a" });
    srv.m("messages:send", { channel: "b", body: "in b" });
    let now = 1_000_000;
    const { make } = setup();
    const s = make({ maxQueries: 1, now: () => now });
    await s.load();
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    now += 10;
    await s.applyPatch(upd("messages:list", { channel: "b" }, srv.q("messages:list", { channel: "b" })));
    expect((await s.runQueryLocally(req("messages:search", { q: "in" })))!.value).toEqual(["in b"]);
    await s.close();
    open.splice(open.indexOf(s), 1);

    now += 31 * 86_400_000;
    const s2 = make({ now: () => now });
    await s2.load();
    expect((await s2.runQueryLocally(req("messages:list", { channel: "b" })))!.value).toEqual([]);
  });

  it("resets the replica (not the pending queue) on an incompatible schema change", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "old" });
    const { make } = setup();
    const s1 = make();
    await s1.load();
    await s1.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    await s1.persistPending.put({ mid: "m1", shard: SHARD, fn: "messages:send", args: {}, createdAt: 1 });
    await s1.close();
    open.splice(open.indexOf(s1), 1);

    const next = defineSchema({
      tables: {
        messages: defineTable({ channel: v.string(), body: v.string(), author: v.optional(v.string()), required: v.number() })
          .index("by_channel", ["channel"])
          .searchIndex("search_body", { searchField: "body", filterFields: ["channel"] }),
        channels: defineTable({ name: v.string() }),
      },
    });
    const s2 = make({ schema: next });
    await s2.load();
    expect((await s2.runQueryLocally(req("messages:list", { channel: "a" })))?.value ?? []).toEqual([]);
    expect((await s2.persistPending.load()).map((r) => r.mid)).toEqual(["m1"]);
  });
});

describe("offline storage: failed commits", () => {
  it("leave refcounts and records as they were, so a later delete still removes the row", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "one" });
    let failNext = false;
    class FlakyBackend extends MemoryBackend {
      override commit(...a: Parameters<MemoryBackend["commit"]>) {
        if (failNext) {
          failNext = false;
          throw new Error("quota");
        }
        return super.commit(...a);
      }
    }
    const s = memoryStorage({ schema, queries: offlineQueries, backend: new FlakyBackend() });
    await s.load();
    const list = srv.q("messages:list", { channel: "a" });
    failNext = true;
    await expect(s.applyPatch(upd("messages:list", { channel: "a" }, list))).rejects.toThrow("quota");
    expect(await s.runQueryLocally(req("messages:list", { channel: "a" }))).toEqual({ value: [], source: "local" });
    await s.applyPatch(upd("messages:list", { channel: "a" }, list));
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["one"]);
    await s.applyPatch(upd("messages:list", { channel: "a" }, [], 2));
    expect((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual([]);
    // dropping records (clear/eviction/retention) too: a failed drop keeps them, a later one removes them
    await s.applyPatch(upd("messages:list", { channel: "a" }, list, 3));
    failNext = true;
    await expect(s.clear()).rejects.toThrow("quota");
    expect(await s.runQueryLocally(req("messages:count"))).toBeUndefined();
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["one"]);
    await s.clear();
    expect((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual([]);
    await s.close();
  });
});

describe("offline storage: async reads that never arrive", () => {
  it("fail loudly instead of resolving row references to undefined", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "one" });
    srv.m("messages:send", { channel: "a", body: "two" });
    const list = srv.q("messages:list", { channel: "a" }) as Doc[];
    // `messages:list` only in `sync` (not registered): its value is stored as row references, read back as a cache.
    const opts = { schema, queries: {}, sync: [{ query: "messages:list" as any, args: { channel: "a" } }] };
    const disk = new MemoryBackend(schema);
    const first = memoryStorage({ ...opts, backend: disk });
    await first.load();
    await first.applyPatch(upd("messages:list", { channel: "a" }, list));
    await first.close();

    // An async reader whose fetch never brings one of the rows (a storage that keeps missing it).
    const lost = list[1]!._id;
    let fetches = 0;
    class StuckBackend extends MemoryBackend {
      override reader(shard: string) {
        const r = super.reader(shard);
        let misses = 0;
        return {
          ...r,
          get misses() {
            return misses;
          },
          get: (table: string, id: string) => {
            if (id === lost) {
              misses++;
              throw new NeedData();
            }
            return r.get(table, id);
          },
          fetch: async () => {
            fetches++;
            misses = 0;
          },
        };
      }
    }
    const stuck = Object.assign(new StuckBackend(schema), { meta: disk.meta, queries: disk.queries, log: disk.log, rows: disk.rows });
    const s = memoryStorage({ ...opts, backend: stuck });
    await s.load();
    // Before: after 100 futile fetches the missing id was absent from the map and the value came back `[doc, undefined]`.
    expect(await s.runQueryLocally(req("messages:list", { channel: "a" }))).toBeUndefined();
    expect(fetches).toBeGreaterThan(0);
    await s.close();
  });
});

describe("MemoryBackend", () => {
  it("keys the diff log by (key, seq) like the SQLite and IndexedDB backends: a re-appended entry replaces, not duplicates", async () => {
    const b = new MemoryBackend(schema);
    const entry = (seq: number, version: number) => ({ key: "k", seq, diff: { t: "set", v: version } as any, version, updatedAt: 1, add: [], remove: [] });
    b.commit(SHARD, { append: [entry(1, 1)] });
    b.commit(SHARD, { append: [entry(2, 2)] });
    b.commit(SHARD, { append: [entry(2, 3)] });
    const { log } = await b.open();
    expect(log.map((e) => [e.seq, e.version])).toEqual([
      [1, 1],
      [2, 3],
    ]);
  });
});
