// What two tabs without `coordinateTabs` leave on the disk: a row that no record holds, or records that this tab never saw.
// `clear()` empties the disk, not only what its own tab knows, and the first use of a store that an older version wrote
// deletes such rows (`prune`). Mutations that wait stay, also where either is cut short.
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { gunzipSync } from "node:zlib";
import { IDBFactory, IDBKeyRange } from "fake-indexeddb";
import { afterEach, describe, expect, it } from "vitest";
import { decodeJson, stableStringify, type LocalIdentity, type PendingMutationRecord } from "@freecorps/ember-client";
import type { SqlDriver } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { recordKey, type OfflineBackend } from "../src/backend.ts";
import { MemoryBackend, memoryStorage, type OfflineStore } from "../src/index.ts";
import { indexedDbStorage } from "../src/indexeddb.ts";
import { sqliteStorage } from "../src/sqlite.ts";
import { offlineQueries, schema } from "./app.ts";
import { backend, type BackendKind } from "./backends.ts";

const SHARD = "org:acme";
const [ana, bob, dan] = [{ subject: "ana" }, { subject: "bob" }, { subject: "dan" }];
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const c of cleanups.splice(0).reverse()) await c();
});

const row = (i: number, body: string, channel = "a") => ({ _id: `messages_01HZY3Q8W5ABCDEFGHJKMNPQ${String(i).padStart(2, "0")}`, _creationTime: i, channel, body });
const put = (s: OfflineStore, fn: string, args: Record<string, unknown>, value: unknown, identity: LocalIdentity | null, version: number, shard = SHARD) =>
  s.applyPatch({ shard, fn: `messages:${fn}`, args, argsJson: stableStringify(args), value, version, epoch: "E", ik: `tag of ${identity?.subject}`, identity });
/** What a registered query reads of the rows of a channel, whoever stored them. */
const reads = async (s: OfflineStore, who: LocalIdentity | null, channel = "a", shard = SHARD) => {
  const args = { channel, n: 5 };
  const r = await s.runQueryLocally({ shard, fn: "messages:latest", args, argsJson: stableStringify(args), identity: who });
  return ((r?.value ?? []) as Array<{ body: string }>).map((d) => d.body);
};
const io = (s: OfflineStore) => (s as unknown as { backend: OfflineBackend }).backend;
/** The texts of all rows on the disk, held by a record or not. */
const onDisk = async (s: OfflineStore, shard = SHARD): Promise<string[]> => {
  const reader = io(s).reader(shard);
  for (;;) {
    try {
      return reader.scan("messages", "by_creation_time", new Uint8Array(), new Uint8Array([255]), true, 1000).map((r) => String(r.doc.body));
    } catch (e) {
      if (!reader.misses) throw e;
      await reader.fetch!();
    }
  }
};
const queued = { mid: "m1", shard: SHARD, fn: "messages:send", args: { body: "queued" }, identity: ana, createdAt: 1 } as unknown as PendingMutationRecord;

// Made with the code of each version: bob in both tabs, and tab 1 stored his `list`; ana signed in, and tab 2 stored the same
// query for her, empty. `replaced`: and one more list of hers; `alone`: then tab 2 called `clear()`. A mutation of hers waits.
type Dump = Record<string, string> & Record<string, Array<Record<string, unknown>>>;
const fixture = JSON.parse(readFileSync(new URL("./fixtures/store-two-tabs.json", import.meta.url), "utf8")) as Record<string, Record<"sqlite" | "indexeddb", Record<"replaced" | "alone", Dump>>>;
type Break = { at: number };
/** A device with such a store. `cut`: from the `at`-th write on, the disk is gone (whatever is not committed by then is lost). */
async function device(version: string, kind: "sqlite" | "indexeddb", left: "replaced" | "alone") {
  const dump = fixture[version]![kind][left];
  const o = { schema, queries: offlineQueries, name: "app", retentionMs: Infinity };
  let make: (cut: Break) => OfflineStore;
  if (kind === "sqlite") {
    const dir = mkdtempSync(join(tmpdir(), "ember-two-tabs-"));
    cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
    for (const [name, data] of Object.entries(dump)) writeFileSync(join(dir, name), gunzipSync(Buffer.from(data as string, "base64")));
    make = (cut) => sqliteStorage({ ...o, open: (n) => cutDriver(createNodeSqliteDriver(join(dir, `${n}.db`)), cut) });
  } else {
    const indexedDB = new IDBFactory();
    await fill(indexedDB, dump);
    make = (cut) => {
      const s = indexedDbStorage({ ...o, indexedDB, IDBKeyRange });
      cutIndexedDb(s, cut);
      return s;
    };
  }
  return async (cut: Break = { at: Infinity }) => {
    const s = make(cut);
    cleanups.push(() => s.close().catch(() => undefined));
    await s.load();
    return s;
  };
}

function cutDriver<D extends SqlDriver>(driver: D, cut: Break): D {
  const exec = driver.exec.bind(driver);
  driver.exec = ((sql: string, ...params: never[]) => {
    if (/^\s*(INSERT|UPDATE|DELETE)/i.test(sql) && --cut.at < 0) throw new Error("the disk is gone");
    return exec(sql, ...params);
  }) as D["exec"];
  return driver;
}

function cutIndexedDb(s: OfflineStore, cut: Break) {
  const be = io(s) as unknown as { db: IDBDatabase | null; open(): Promise<unknown> };
  const open = be.open.bind(be);
  be.open = async () => {
    const out = await open();
    const db = be.db!;
    const transaction = db.transaction.bind(db);
    db.transaction = ((names: string[], mode?: IDBTransactionMode) => {
      const tx = transaction(names, mode);
      const objectStore = tx.objectStore.bind(tx);
      tx.objectStore = (name) => {
        const store = objectStore(name);
        return new Proxy(store, {
          get: (_, k) => {
            const v = (store as unknown as Record<PropertyKey, unknown>)[k];
            if (typeof v !== "function") return v;
            return (...a: unknown[]) => {
              if ((k !== "put" && k !== "add" && k !== "delete") || --cut.at >= 0) return v.apply(store, a);
              if (cut.at === -1) tx.abort();
              return {};
            };
          },
        });
      };
      return tx;
    }) as IDBDatabase["transaction"];
    return out;
  };
}

/** A database as `IndexedDbBackend` lays it out, with these records in it. */
async function fill(factory: IDBFactory, dump: Dump) {
  await indexedDbStorage({ schema, name: "app", indexedDB: factory, IDBKeyRange }).load();
  const db = await new Promise<IDBDatabase>((resolve) => {
    const r = factory.open("app");
    r.onsuccess = () => resolve(r.result);
  });
  const tx = db.transaction(Object.keys(dump), "readwrite");
  for (const [name, values] of Object.entries(dump)) {
    for (const x of values as Array<Record<string, unknown>>) {
      if (name === "meta") tx.objectStore(name).put(x.v, x.k as string);
      else tx.objectStore(name).put(Object.fromEntries(Object.entries(decodeJson(JSON.stringify(x)) as object).map(([k, v]) => [k, v instanceof Uint8Array ? v.slice().buffer : v])));
    }
  }
  await new Promise((resolve) => (tx.oncomplete = resolve));
  db.close();
}

const OLD = ["0.12.2", "0.12.3"].flatMap((version) => (["sqlite", "indexeddb"] as const).flatMap((kind) => (["replaced", "alone"] as const).map((left) => [version, kind, left] as const)));
describe.each(OLD)("a row that two tabs of %s left behind, %s, %s", (version, kind, left) => {
  const hers = left === "replaced" ? ["ana's"] : [];

  it("nobody reads it, from the first start on, and it goes from the disk; a list that a record holds and a write that waits stay", async () => {
    for (const who of [ana, bob, dan, null]) {
      const open = await device(version, kind, left);
      let s = await open();
      expect(await onDisk(s)).toEqual(["bob's", ...hers]);
      if (who) await s.setIdentity(who);
      expect([who, await reads(s, who)]).toEqual([who, []]);
      expect(await onDisk(s)).toEqual(!who || who === ana ? hers : []);
      await s.close();
      s = await open();
      if (who === ana) expect(await reads(s, ana, "b")).toEqual(hers);
      expect(await s.persistPending.load()).toEqual([queued]);
    }
  });

  it("clear() takes it along, and leaves the write that waits", async () => {
    const open = await device(version, kind, left);
    let s = await open();
    await s.clear();
    for (const channel of ["a", "b"]) expect(await reads(s, ana, channel)).toEqual([]);
    expect(await onDisk(s)).toEqual([]);
    await s.close();
    s = await open();
    expect([await onDisk(s), await s.persistPending.load()]).toEqual([[], [queued]]);
  });

  it.each(["the first use", "clear()"])("%s is cut short at each of its writes: the next start finds everything as it was, and does it again", async (what) => {
    const act = (s: OfflineStore) => (what === "clear()" ? s.clear() : reads(s, ana));
    let cuts = 0;
    for (let at = 0; ; at++) {
      const open = await device(version, kind, left);
      const cut = { at: Infinity };
      let s = await open(cut);
      // (More than one of them: all go, or none.)
      await io(s).commit(SHARD, { upsert: [{ table: "messages", doc: row(3, "bob's") }, { table: "messages", doc: row(4, "bob's") }] });
      cut.at = at;
      const failed = await act(s).then(
        () => false,
        () => true,
      );
      if (!failed && cut.at >= 0) break;
      cuts++;
      await s.close().catch(() => undefined);
      s = await open();
      const rows = await onDisk(s);
      // (Whole, or one of the two steps of the first use is done. Never a list of hers without its row.)
      expect([["bob's", ...hers, "bob's", "bob's"], hers, ...(what === "clear()" ? [[]] : [])]).toContainEqual(rows);
      expect(await s.persistPending.load()).toEqual([queued]);
      expect(await reads(s, ana, "b")).toEqual(rows.includes("ana's") ? hers : []);
      await act(s);
      expect([await reads(s, ana), await onDisk(s)]).toEqual([[], what === "clear()" ? [] : hers]);
      await s.close();
    }
    expect(cuts).toBeGreaterThan(0);
  });
});

const SHARED: BackendKind[] = ["memory", "sqlite", "expo-sqlite", "indexeddb"];
describe.each(SHARED)("clear() in one of two tabs: %s", (kind) => {
  const tabs = async () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const open = async () => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      return s;
    };
    const [one, two] = [await open(), await open()];
    for (const t of [one, two]) {
      await t.setIdentity(bob);
      await reads(t, bob);
    }
    return { open, one, two };
  };

  it.each(["nothing", "another query", "the same query"])("what the other one stored goes too, also after a restart: ana stores %s", async (then) => {
    const { open, one, two } = await tabs();
    await put(two, "count", {}, 1, bob, 1);
    await put(one, "list", { channel: "a" }, [row(1, "bob's")], bob, 1);
    // (A shard that tab 2 never heard of.)
    await put(one, "list", { channel: "a" }, [row(1, "bob's")], bob, 1, "org:other");
    await two.persistPending.put(queued);
    await two.setIdentity(null);
    await two.clear();
    const after = await open();
    expect([await onDisk(after), await onDisk(after, "org:other")]).toEqual([[], []]);
    await two.setIdentity(ana);
    if (then === "another query") await put(two, "count", {}, 1, ana, 2);
    if (then === "the same query") await put(two, "list", { channel: "a" }, [], ana, 2);
    expect([await reads(two, ana), await reads(two, ana, "a", "org:other")]).toEqual([[], []]);
    await one.close();
    await two.close();
    for (const who of [ana, dan, null]) {
      const s = await open();
      if (who) await s.setIdentity(who);
      for (const shard of [SHARD, "org:other"]) expect([who, shard, await reads(s, who, "a", shard), await onDisk(s, shard)]).toEqual([who, shard, [], []]);
      expect(await s.persistPending.load()).toEqual([queued]);
      await s.close();
    }
  });

  it("an open watch runs again, and the next value is stored as after a fresh start", async () => {
    const { open, two } = await tabs();
    await put(two, "list", { channel: "a" }, [row(1, "bob's")], bob, 1);
    const seen: unknown[] = [];
    const args = { channel: "a", n: 5 };
    two.watchQueryLocally({ shard: SHARD, fn: "messages:latest", args, argsJson: stableStringify(args), identity: bob }, (r) => seen.push((r?.value as Array<{ body: string }>)?.map((d) => d.body)));
    await two.flush();
    const saved: unknown[] = [];
    two.onSaved((n) => saved.push(n.put.length, n.drop.length));
    await two.clear();
    await two.flush();
    await put(two, "list", { channel: "a" }, [row(1, "bob's")], bob, 1);
    await two.flush();
    expect([seen, saved]).toEqual([[["bob's"], [], ["bob's"]], [0, 1, 1, 0]]);
    expect(await onDisk(await open())).toEqual(["bob's"]);
    await put(two, "list", { channel: "a" }, [], bob, 2);
    expect(await onDisk(await open())).toEqual([]);
  });

  it("one that fails in the second of three shards: the others are gone all the same, it says so at the end, and the next one takes that one", async () => {
    const { open, one: s } = await tabs();
    const shards = [SHARD, "org:other", "org:third"];
    for (const shard of shards) await put(s, "list", { channel: "a" }, [row(1, "bob's")], bob, 1, shard);
    const be = io(s);
    const commit = be.commit.bind(be);
    be.commit = (shard, c) => {
      if (shard === "org:other") throw new Error("disk");
      return commit(shard, c);
    };
    await expect(s.clear()).rejects.toThrow("disk");
    be.commit = commit;
    const next = await open();
    for (const t of [s, next]) expect(await Promise.all(shards.map((shard) => reads(t, bob, "a", shard)))).toEqual([[], ["bob's"], []]);
    // (And it still knows whose that is.)
    await s.setIdentity(ana);
    expect(await reads(s, ana, "a", "org:other")).toEqual([]);
    await s.clear();
    expect(await Promise.all(shards.map((shard) => onDisk(s, shard)))).toEqual([[], [], []]);
  });
});

describe.each(["memory", "sqlite", "indexeddb"] as const)("clear() where something cannot be read: %s", (kind) => {
  const shards = [SHARD, "org:other", "org:third"];
  const setup = async () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const s = b.make({ schema, queries: offlineQueries });
    cleanups.push(() => s.close().catch(() => undefined));
    await s.load();
    for (const shard of shards) await put(s, "list", { channel: "a" }, [row(1, "bob's")], bob, 1, shard);
    // Not read yet in this session, as after a start of SQLite.
    const be = io(s);
    const next = memoryStorage({ schema, queries: offlineQueries, backend: be as MemoryBackend });
    return { be, next, left: () => Promise.all(shards.map((shard) => onDisk(next, shard))) };
  };
  const lazily = (be: OfflineBackend, unreadable: string) => {
    const open = be.open.bind(be);
    be.open = async () => ({ meta: (await open()).meta, queries: [], log: [], lazy: shards });
    be.openShard = (shard) => {
      if (shard === unreadable) throw new Error("not JSON");
      return { queries: [], log: [] };
    };
  };

  it("a shard whose records cannot be read is emptied as well", async () => {
    for (const shard of shards) {
      const { be, next, left } = await setup();
      lazily(be, shard);
      await next.clear();
      expect([shard, await left()]).toEqual([shard, [[], [], []]]);
    }
  });

  it("a backend that cannot empty one unread: the others are gone, and it says so", async () => {
    for (const shard of shards) {
      const { be, next, left } = await setup();
      lazily(be, shard);
      await next.load();
      be.storedShards = undefined as never;
      await expect(next.clear()).rejects.toThrow("not JSON");
      expect([shard, await left()]).toEqual([shard, shards.map((s) => (s === shard ? ["bob's"] : []))]);
    }
  });

  it("nor does a list of the shards that cannot be read keep those it knows", async () => {
    const { be, next, left } = await setup();
    lazily(be, "none");
    await next.load();
    be.storedShards = () => {
      throw new Error("no list");
    };
    await expect(next.clear()).rejects.toThrow("no list");
    expect(await left()).toEqual([[], [], []]);
  });
});

describe.each(["memory", "sqlite", "indexeddb", "tinybase"] as const)("nothing of a shard is left after `Commit.all`: %s", (kind) => {
  it("nor the log, nor what the backend had read", async () => {
    const b = backend(kind);
    cleanups.push(b.cleanup);
    const open = async () => {
      const s = b.make({ schema, queries: offlineQueries });
      cleanups.push(() => s.close().catch(() => undefined));
      await s.load();
      return s;
    };
    const s = await open();
    // Whole, and then a change of it, which goes to the log.
    const rows = Array.from({ length: 10 }, (_, i) => row(i + 1, `bob's ${i}`));
    await put(s, "list", { channel: "a" }, rows, bob, 1);
    await put(s, "list", { channel: "a" }, rows.slice(1), bob, 2);
    expect((await onDisk(s)).length).toBe(9);
    // By the backend alone: the store names each record that it knows, and its log goes with that.
    const be = io(s);
    await be.commit(SHARD, { all: true });
    expect(await onDisk(s)).toEqual([]);
    const { log = [] } = await be.open();
    expect(kind === "sqlite" ? (be.openShard!(SHARD) as { log: unknown[] }).log : log).toEqual([]);
  });
});

it.each(SHARED)("the rows that a record holds are those of its log too, and no other shard's are touched: %s", async (kind) => {
  const b = backend(kind);
  cleanups.push(b.cleanup);
  const s = b.make({ schema, queries: offlineQueries });
  cleanups.push(() => s.close());
  await s.load();
  const be = io(s);
  for (const shard of [SHARD, `${SHARD}:2`]) {
    const key = recordKey(shard, "messages:list", "{}");
    const at = { version: 1, updatedAt: Date.now() };
    await be.commit(shard, {
      put: [{ key, shard, fn: "messages:list", args: {}, argsJson: "{}", value: [], ids: [row(1, "")._id, row(2, "")._id], ...at }],
      append: [
        { key, seq: 1, diff: { remove: [], upsert: [] }, add: [row(3, "")._id, row(4, "")._id], remove: [row(1, "")._id], ...at },
        { key, seq: 2, diff: { remove: [], upsert: [] }, add: [], remove: [row(4, "")._id], ...at },
      ],
      upsert: [1, 2, 3, 4, 5].map((i) => ({ table: "messages", doc: row(i, String(i)) })),
    });
  }
  await be.prune!(SHARD);
  expect([await onDisk(s), await onDisk(s, `${SHARD}:2`)]).toEqual([["2", "3"], ["1", "2", "3", "4", "5"]]);
  await be.commit(SHARD, { all: true });
  expect([await onDisk(s), await onDisk(s, `${SHARD}:2`)]).toEqual([[], ["1", "2", "3", "4", "5"]]);
});

it("TinyBase: a row that the app wrote itself stays at the first use, and goes with clear()", async () => {
  const b = backend("tinybase");
  cleanups.push(b.cleanup);
  const s = b.make({ schema, queries: offlineQueries });
  cleanups.push(() => s.close());
  await s.load();
  const { store } = io(s) as unknown as { store: { setRow(t: string, id: string, r: object): void; getTable(t: string): object; setTable(t: string, rows: object): void } };
  const mine = row(1, "the app's");
  store.setRow("messages", mine._id, mine);
  store.setTable("settings", { theme: { dark: true } });
  for (const shard of [SHARD, "org:other"]) await put(s, "list", { channel: "b" }, [row(shard === SHARD ? 2 : 3, shard, "b")], ana, 1, shard);
  expect(await reads(s, ana)).toEqual(["the app's"]);
  await s.clear();
  expect([store.getTable("messages"), store.getTable("settings")]).toEqual([{}, { theme: { dark: true } }]);
});

it("TinyBase: rows of a shard that the list of shards has lost go with clear() too (two tabs whose copies the app keeps in step: the list of the last one that wrote it stays)", async () => {
  const b = backend("tinybase");
  cleanups.push(b.cleanup);
  const s = b.make({ schema, queries: offlineQueries });
  cleanups.push(() => s.close());
  await s.load();
  const { store } = io(s) as unknown as { store: { setRow(t: string, id: string, r: object): void; getTable(t: string): object } };
  await put(s, "list", { channel: "a" }, [row(1, "ana's")], ana, 1);
  store.setRow("messages", row(2, "")._id, { ...row(2, "bob's"), _shard: "org:lost" });
  store.setRow("_ember_queries", recordKey("org:gone", "messages:list", "{}"), { record: "{}" });
  await s.clear();
  expect([store.getTable("messages"), store.getTable("_ember_queries")]).toEqual([{}, {}]);
});

it("in memory: what is left of a log without its record goes with clear() too", async () => {
  const be = new MemoryBackend();
  const s = memoryStorage({ schema, queries: offlineQueries, backend: be });
  await s.load();
  const entry = (shard: string) => ({ key: recordKey(shard, "messages:list", "{}"), seq: 1, diff: { remove: [], upsert: [] }, version: 1, updatedAt: 1, add: [], remove: [] });
  // (As a tab writes it that did not hear of the `clear()` of another one.)
  await put(s, "list", { channel: "a" }, [row(1, "ana's")], ana, 1);
  for (const shard of [SHARD, "org:other"]) be.commit(shard, { append: [entry(shard)] });
  await s.clear();
  expect([be.log.size, be.queries.size]).toEqual([0, 0]);
});
