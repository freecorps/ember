// TinyBase specifics: the app's own Store holds the replica in plain tables (readable and reactive in TinyBase),
// app writes to those tables re-run local queries, and values JSON cannot carry survive the round trip.
import { describe, expect, it } from "vitest";
import { createMergeableStore, createStore } from "tinybase";
import { stableStringify, type LocalQueryResult } from "@freecorps/ember-client";
import { defineSchema, defineTable, makeId, query, v, type Doc } from "@freecorps/ember-server";
import { engineServer, offlineQueries, schema } from "./app.ts";
import type { OfflineBackend } from "../src/backend.ts";
import type { OfflineStore } from "../src/index.ts";
import { tinybaseStorage, type TinyStore } from "../src/tinybase.ts";

const SHARD = "org:acme";
const req = (fn: string, args: Record<string, unknown> = {}, shard = SHARD) => ({ shard, fn, args, argsJson: stableStringify(args), identity: null });
const bodies = (x: unknown) => (x as Doc[]).map((d) => (d as { body?: unknown }).body);
const upd = (fn: string, args: Record<string, unknown>, value: unknown, version = 1, shard = SHARD) => ({ shard, fn, args, argsJson: stableStringify(args), value, version });

describe("tinybase storage", () => {
  it("puts replicated rows in the app's tables and re-runs local queries when the app writes them", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hello" });
    const store = createStore();
    const s = tinybaseStorage({ store: store as unknown as TinyStore, schema, queries: offlineQueries });
    await s.load();
    const list = srv.q("messages:list", { channel: "a" }) as Doc[];
    await s.applyPatch(upd("messages:list", { channel: "a" }, list));
    const id = list[0]!._id;
    // the app reads it as a TinyBase table: plain cells, first shard untagged
    expect(store.getRow("messages", id)).toEqual({ _id: id, _creationTime: list[0]!._creationTime, channel: "a", body: "hello" });
    let reactive = 0;
    store.addTableListener("messages", () => reactive++);

    const seen: Array<LocalQueryResult | undefined> = [];
    s.watchQueryLocally(req("messages:search", { q: "edited" }), (r) => seen.push(r));
    await s.flush();
    await s.flush();
    store.setCell("messages", id, "body", "edited by the app");
    await s.flush();
    await s.flush();
    expect(seen.map((r) => r!.value)).toEqual([[], ["edited by the app"]]);
    // the server stays the source of truth: its next value rewrites the row
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 2));
    expect(store.getCell("messages", id, "body")).toBe("hello");
    expect(reactive).toBe(2);

    // another shard's rows carry `_shard`
    srv.m("messages:send", { channel: "z", body: "other shard" });
    const z = srv.q("messages:list", { channel: "z" }) as Doc[];
    await s.applyPatch(upd("messages:list", { channel: "z" }, z, 1, "org:other"));
    expect(store.getCell("messages", z[0]!._id, "_shard")).toBe("org:other");
    expect((await s.runQueryLocally(req("messages:list", { channel: "z" }, "org:other")))!.value).toEqual(z);
    expect((await s.runQueryLocally(req("messages:list", { channel: "z" })))!.value).toEqual([]);
    await s.close();
  });

  it("a failed save puts the Store back: no row or record the offline store does not own", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hello" });
    const store = createStore();
    let failSave = false;
    const persister = {
      load: async () => {},
      save: async () => {
        if (failSave) throw new Error("quota exceeded");
      },
    };
    const s = tinybaseStorage({ store: store as unknown as TinyStore, persister, schema, queries: offlineQueries });
    await s.load();
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" })));
    const before = { tables: store.getTables(), values: store.getValues() };

    srv.m("messages:send", { channel: "a", body: "bye" });
    srv.m("messages:send", { channel: "z", body: "other shard" });
    failSave = true;
    await expect(s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 2))).rejects.toThrow("quota exceeded");
    await expect(s.applyPatch(upd("messages:list", { channel: "z" }, srv.q("messages:list", { channel: "z" }), 2, "org:other"))).rejects.toThrow("quota exceeded");
    await expect(s.persistPending.setClientId("c1")).rejects.toThrow("quota exceeded");
    expect(await s.persistPending.getClientId()).toBe(null);
    expect({ tables: store.getTables(), values: store.getValues() }).toEqual(before);
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["hello"]);

    // The next server value (saved this time) lands normally, the second shard too.
    failSave = false;
    await s.applyPatch(upd("messages:list", { channel: "a" }, srv.q("messages:list", { channel: "a" }), 3));
    await s.applyPatch(upd("messages:list", { channel: "z" }, srv.q("messages:list", { channel: "z" }), 3, "org:other"));
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)).toEqual(["hello", "bye"]);
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "z" }, "org:other")))!.value)).toEqual(["other shard"]);
    await s.close();
  });

  it("a failed batch of the queue: a mutation queued after it still sorts after one written while it was saving", async () => {
    const store = createStore();
    let gate: Promise<void> | null = null;
    let open!: () => void;
    const persister = {
      load: async () => {},
      save: async () => {
        if (!gate) return;
        const g = gate;
        gate = null;
        await g;
        throw new Error("quota exceeded");
      },
    };
    const s = tinybaseStorage({ store: store as unknown as TinyStore, persister, schema, queries: offlineQueries });
    await s.load();
    type Be = { putPending(r: unknown): Promise<void>; batchPending(ops: unknown[]): Promise<void>; loadPending(): Promise<Array<{ mid: string }>> };
    const be = (s as unknown as { backend: Be }).backend;
    const rec = (mid: string) => ({ mid, shard: SHARD, fn: "messages:send", args: {}, createdAt: 1, identity: null });
    await be.putPending(rec("first"));
    gate = new Promise<void>((r) => (open = r));
    const failed = be.batchPending([{ mid: "lost", record: rec("lost") }]);
    // Written while the batch is still saving (its save waits for the batch's): it stays.
    const kept = be.putPending(rec("kept"));
    open();
    await expect(failed).rejects.toThrow("quota exceeded");
    await kept;
    await be.putPending(rec("after"));
    expect((await be.loadPending()).map((r) => r.mid)).toEqual(["first", "kept", "after"]);
    await s.close();
  });

  it("keeps values JSON cannot carry (int64, bytes, NaN, nested objects, null)", async () => {
    const odd = defineSchema({
      tables: { blobs: defineTable({ n: v.int64(), data: v.bytes(), f: v.float64(), meta: v.object({ tags: v.array(v.string()), x: v.null() }) }) },
    });
    const all = query({ handler: (ctx: any) => ctx.db.query("blobs").collect() });
    const store = createStore();
    const s = tinybaseStorage({ store: store as unknown as TinyStore, schema: odd, queries: { "blobs:all": all } });
    await s.load();
    const doc = { _id: makeId(odd.manifest.tables.blobs!.idPrefix, 1, Math.random), _creationTime: 1, n: 2n ** 62n, data: new Uint8Array([0, 255]), f: Number.NaN, meta: { tags: ["a"], x: null } };
    await s.applyPatch(upd("blobs:all", {}, [doc]));
    const back = (await s.runQueryLocally(req("blobs:all")))!;
    expect(back.source).toBe("local");
    expect(back.value).toEqual([doc]);
    await s.close();
  });
  it("its own commits keep the decoded rows current: a table is decoded once, not again per commit", async () => {
    const srv = engineServer();
    for (let i = 0; i < 30; i++) srv.m("messages:send", { channel: "a", body: `m${i}` });
    const store = createStore();
    let decodes = 0;
    // TinyBase's store is frozen (closures): a plain object with its methods, `getTable` counted.
    const counted = Object.fromEntries(Object.entries(store)) as unknown as TinyStore;
    counted.getTable = (t: string) => (t === "messages" && decodes++, store.getTable(t) as ReturnType<TinyStore["getTable"]>);
    const s = tinybaseStorage({ store: counted, schema, queries: offlineQueries });
    await s.load();
    let list = srv.q("messages:list", { channel: "a" }) as Doc[];
    await s.applyPatch(upd("messages:list", { channel: "a" }, list));
    expect((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual(list);
    const after = decodes;
    for (let v = 2; v < 12; v++) {
      list = list.map((d, i) => (i === v ? { ...d, body: `edited ${v}` } : d));
      await s.applyPatch(upd("messages:list", { channel: "a" }, list, v));
      expect((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value).toEqual(list);
      expect((await s.runQueryLocally(req("messages:one", { id: list[v]!._id })))!.value).toEqual(list[v]);
    }
    expect(decodes).toBe(after);
    // the app's own write still invalidates (and is seen)
    store.setCell("messages", list[0]!._id, "body", "app");
    expect(bodies((await s.runQueryLocally(req("messages:list", { channel: "a" })))!.value)[0]).toBe("app");
    await s.close();
  });
});

describe("tinybase: a row without `_shard` belongs to the shard whose record holds it, whatever the list of shards says", () => {
  const ana = { subject: "ana" };
  const A = { channel: "a" };
  const row = (i: number, body: string) => ({ _id: `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`, _creationTime: i, channel: "a", body });
  const open = async (store: unknown) => {
    const s = tinybaseStorage({ store: store as TinyStore, schema, queries: offlineQueries });
    await s.load();
    return s;
  };
  const put = (s: OfflineStore, shard: string, rows: Doc[], version = 1) => s.applyPatch({ ...upd("messages:list", A, rows, version, shard), identity: ana });
  /** (By another query than the stored one: it reads the rows, not the record.) */
  const latest = (shard: string) => ({ ...req("messages:latest", { channel: "a", n: 9 }, shard), identity: ana });
  const reads = async (s: OfflineStore, shard: string) => ((await s.runQueryLocally(latest(shard)))!.value as Doc[]).map((d) => d.body).sort();
  const be = (s: OfflineStore) => (s as unknown as { backend: OfflineBackend }).backend;

  it("a list that was lost, and begun again with another shard", async () => {
    const store = createStore();
    let s = await open(store);
    const rows = Array.from({ length: 40 }, (_, i) => row(i + 10, `a${i + 10}`));
    await put(s, "org:a", rows.slice(1));
    // (The first row is held by the log of the record only.)
    await put(s, "org:a", rows, 2);
    expect(Object.keys(store.getTable("_ember_log"))).toHaveLength(1);
    await s.close();
    store.delValue("_ember_shards");
    s = await open(store);
    await put(s, "org:b", [row(3, "b")]);
    expect(store.getValue("_ember_shards")).toBe('["org:b"]');
    expect([await reads(s, "org:b"), await reads(s, "org:a")]).toEqual([["b"], rows.slice(-9).map((d) => d.body)]);
    // A row that somebody else writes is told of as its shard's.
    const seen: unknown[] = [];
    const stop = s.watchQueryLocally(latest("org:a"), (r) => seen.push((r!.value as Doc[]).some((d) => d.body === "edited")));
    await s.flush();
    store.setCell("messages", rows.at(-1)!._id, "body", "edited");
    await s.flush();
    await s.flush();
    expect(seen).toEqual([false, true]);
    store.setCell("messages", rows.at(-1)!._id, "body", rows.at(-1)!.body);
    stop();
    // One shard is emptied, and the other keeps its rows.
    await be(s).commit("org:b", { all: true });
    expect([await reads(s, "org:b"), await reads(s, "org:a")]).toEqual([[], rows.slice(-9).map((d) => d.body)]);
    expect(Object.keys(store.getTable("messages"))).toHaveLength(40);
    // (As the first thing after a start, too.)
    for (const first of [true, false]) {
      await s.close();
      s = await open(store);
      if (first) await put(s, "org:b", [row(3, "b")], 2);
    }
    await be(s).commit("org:a", { all: true });
    expect(Object.keys(store.getTable("messages"))).toEqual([row(3, "")._id]);
    await s.close();
  });

  it("two tabs that began with a shard each, whose copies the app keeps in step", async () => {
    const [x, y] = [createMergeableStore("x"), createMergeableStore("y")];
    let [s, t] = [await open(x), await open(y)];
    await put(s, "org:a", [row(1, "a")]);
    await put(t, "org:b", [row(2, "b")]);
    // Tab 1 watches the other shard: it hears of the row there, and nothing appears in its own.
    const seen: Record<string, unknown[]> = { "org:a": [], "org:b": [] };
    for (const shard of ["org:a", "org:b"]) s.watchQueryLocally(latest(shard), (r) => seen[shard]!.push((r!.value as Doc[]).map((d) => d.body)));
    await s.flush();
    x.merge(y);
    await s.flush();
    await s.flush();
    expect([seen["org:a"]!.at(-1), seen["org:b"]!.at(-1)]).toEqual([["a"], ["b"]]);
    expect(x.getContent()).toEqual(y.getContent());
    for (const restart of [false, true]) {
      if (restart) {
        await Promise.all([s.close(), t.close()]);
        [s, t] = [await open(x), await open(y)];
      }
      for (const tab of [s, t]) expect([await reads(tab, "org:a"), await reads(tab, "org:b")]).toEqual([["a"], ["b"]]);
    }
    await Promise.all([s.close(), t.close()]);
  });

  it("one that records of two shards hold is the first one's, as before; one that none holds too (the app's own)", async () => {
    const store = createStore();
    const s = await open(store);
    await put(s, "org:b", [row(3, "b")]);
    await put(s, "org:a", [row(1, "both")]);
    expect([await reads(s, "org:b"), await reads(s, "org:a")]).toEqual([["b"], ["both"]]);
    await put(s, "org:b", [row(1, "both, by b")], 2);
    store.setRow("messages", row(2, "")._id, row(2, "the app's"));
    expect([await reads(s, "org:b"), await reads(s, "org:a")]).toEqual([["both, by b", "the app's"], []]);
    await s.close();
  });
  it("a row that comes before the record that holds it changes its shard with the record", async () => {
    const [from, store] = [createStore(), createStore()];
    const [s, t] = [await open(from), await open(store)];
    await put(s, "org:a", [row(1, "a")]);
    await put(t, "org:b", [row(2, "b")]);
    const seen: unknown[] = [];
    t.watchQueryLocally(latest("org:b"), (r) => seen.push((r!.value as Doc[]).map((d) => d.body).sort()));
    await t.flush();
    for (const table of ["messages", "_ember_queries"]) {
      for (const [id, r] of Object.entries(from.getTable(table))) store.setRow(table, id, r);
      await t.flush();
      await t.flush();
    }
    expect(seen).toEqual([["b"], ["a", "b"], ["b"]]);
    expect(await reads(t, "org:a")).toEqual(["a"]);
    await Promise.all([s.close(), t.close()]);
  });
});
