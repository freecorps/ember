// The SQLite backends' connection handling (PR 3B-1): shard databases open on demand under an LRU bound (migrated once
// per session), expo-sqlite reuses prepared statements and relaxes fsync only where the server can resend the data.
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stableStringify } from "@freecorps/ember-client";
import { defineSchema, defineTable, v, type LocalSchema, type SqlDriver } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { engineServer, offlineQueries, schema } from "./app.ts";
import { NodeExpoDatabase } from "./backends.ts";
import { SQLITE_COMPANIONS, SqliteBackend, sqliteStorage, VACUUM_EVERY } from "../src/sqlite.ts";
import { createOfflineStorage } from "../src/store.ts";
import { expoSqliteDriver, expoSqliteStorage } from "../src/expo-sqlite.ts";

const prng = (seed: number) => {
  let a = seed * 0x9e3779b9;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
};
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});
const tmp = () => {
  const d = mkdtempSync(join(tmpdir(), "ember-sqlite-"));
  dirs.push(d);
  return d;
};
const upd = (shard: string, value: unknown, version = 1) => ({ shard, fn: "messages:list", args: { channel: "a" }, argsJson: stableStringify({ channel: "a" }), value, version });
const req = (shard: string) => ({ shard, fn: "messages:list", args: { channel: "a" }, argsJson: stableStringify({ channel: "a" }), identity: null });

describe("shard databases under an LRU bound", () => {
  it("at most maxOpenShards stay open; an evicted shard reopens transparently without migrating again", async () => {
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hi" });
    const list = srv.q("messages:list", { channel: "a" });
    const dir = tmp();
    const open = new Set<string>();
    let opens = 0;
    let migrations = 0;
    let peak = 0;
    const openDb = (n: string): SqlDriver & { close(): void } => {
      const d = createNodeSqliteDriver(join(dir, `${n}.db`));
      opens++;
      open.add(n);
      peak = Math.max(peak, open.size);
      return {
        exec: (sql, ...p) => {
          if (/_ember_local_queries" \("key" TEXT PRIMARY KEY/.test(sql)) migrations++;
          return d.exec(sql, ...p);
        },
        transaction: (f) => d.transaction(f),
        close: () => {
          open.delete(n);
          d.close?.();
        },
      };
    };
    const shards = ["s:1", "s:2", "s:3"];
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: openDb, maxOpenShards: 2 });
    await s.load();
    for (const sh of shards) await s.applyPatch(upd(sh, list));
    expect(open.size).toBe(3); // main + 2 shards
    expect(migrations).toBe(3);
    for (const sh of shards) expect((await s.runQueryLocally(req(sh)))!.value).toEqual(list);
    expect(open.size).toBe(3);
    expect(migrations).toBe(3);
    expect(opens).toBeGreaterThan(4);
    // Evicted before the next one opens: never main + 3, even for a moment.
    expect(peak).toBe(3);
    await s.close();
    expect(open.size).toBe(0);
    // A reload opens the main database only; each shard's records are read on first use, under the same bound.
    const s2 = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: openDb, maxOpenShards: 1 });
    await s2.load();
    expect(open.size).toBe(1);
    for (const sh of shards) expect((await s2.runQueryLocally(req(sh)))!.value).toEqual(list);
    expect(open.size).toBe(2);
    await s2.close();
  });

  it("a driver that cannot be closed is kept and reused (never dropped open); one whose close throws stays open", async () => {
    const dir = tmp();
    const opens = new Map<string, number>();
    const closes = new Map<string, number>();
    let throwing = true;
    const kind = (n: string) => (n === "m" ? "main" : (["none", "throws", "ok", "ok"] as const)[order.indexOf(n) - 1]!);
    const order: string[] = [];
    const openDb = (n: string): SqlDriver & { close?(): void } => {
      if (!order.includes(n)) order.push(n);
      opens.set(n, (opens.get(n) ?? 0) + 1);
      const d = createNodeSqliteDriver(join(dir, `${n}.db`));
      const base = { exec: (sql: string, ...p: Parameters<SqlDriver["exec"]>[1][]) => d.exec(sql, ...p), transaction: <T>(f: () => T) => d.transaction(f) };
      if (kind(n) === "none") return base;
      return {
        ...base,
        close: () => {
          if (throwing && kind(n) === "throws") throw new Error("busy");
          closes.set(n, (closes.get(n) ?? 0) + 1);
          d.close?.();
        },
      };
    };
    const be = new SqliteBackend(schema, openDb, "m", { maxOpenShards: 1 });
    await be.open();
    const shards = ["s:none", "s:throws", "s:ok1", "s:ok2"];
    for (let round = 0; round < 3; round++) for (const sh of shards) be.commit(sh, {});
    const [none, throws, ok1, ok2] = order.slice(1);
    // The unclosable and the failing ones opened once (kept, reused); the closable ones take turns under the bound.
    expect(opens.get(none!)).toBe(1);
    expect(opens.get(throws!)).toBe(1);
    expect(opens.get(ok1!)).toBeGreaterThan(1);
    expect(closes.get(ok2!)).toBeGreaterThan(0);
    throwing = false;
    be.commit("s:ok1", {});
    expect(closes.get(throws!)).toBe(1);
    expect(opens.get(throws!)).toBe(1);
    be.close();
  });
});

describe("cold start reads one shard at a time", () => {
  const seed = async (dir: string, shards: string[], opts: { now?: () => number } = {}) => {
    const srv = engineServer();
    for (let i = 0; i < 4; i++) srv.m("messages:send", { channel: "a", body: `m${i}` });
    const list = srv.q("messages:list", { channel: "a" });
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)), ...opts });
    await s.load();
    for (const sh of shards) await s.applyPatch(upd(sh, list));
    await s.close();
    return list;
  };
  const counting = (dir: string) => {
    const opened: string[] = [];
    const open = (n: string) => (opened.push(n), createNodeSqliteDriver(join(dir, `${n}.db`)));
    return { opened, open };
  };

  it("load, the client id and the pending queue (what hello waits for) open the main database only", async () => {
    const dir = tmp();
    const shards = Array.from({ length: 6 }, (_, i) => `org:${i}`);
    const list = await seed(dir, shards);
    const { opened, open } = counting(dir);
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open });
    await s.load();
    await s.persistPending.getClientId();
    await s.persistPending.load();
    expect(opened).toEqual(["m"]);
    expect((await s.runQueryLocally(req("org:3")))!.value).toEqual(list);
    expect(opened.length).toBe(2);
    // A write to an unread shard reads its records first: the same value at the same version is coalesced.
    let commits = 0;
    const be = (s as unknown as { backend: SqliteBackend }).backend;
    const commit = be.commit.bind(be);
    be.commit = (shard, c) => (commits++, commit(shard, c));
    await s.applyPatch({ ...upd("org:5", structuredClone(list)), epoch: "E" });
    expect(opened.length).toBe(3);
    expect(commits).toBe(1); // no owner: taken
    await s.applyPatch({ ...upd("org:5", structuredClone(list)), epoch: "E", identity: { subject: "a" } });
    await s.applyPatch({ ...upd("org:5", structuredClone(list)), epoch: "E", identity: { subject: "a" } });
    expect(commits).toBe(3); // the one without an owner goes, the owner's value once, then coalesced
    await s.close();
  });

  it("retention applies to a shard when it is first read; clear() reads and drops every shard", async () => {
    const dir = tmp();
    let now = 1_000_000;
    await seed(dir, ["org:a", "org:b"], { now: () => now });
    now += 40 * 86_400_000;
    const { opened, open } = counting(dir);
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, now: () => now });
    await s.load();
    expect(opened).toEqual(["m"]);
    // Stale: dropped as the shard is read, so the local run finds nothing replicated.
    expect((await s.runQueryLocally(req("org:a")))!.value).toEqual([]);
    await s.clear();
    expect(opened.length).toBe(3);
    await s.close();
  });

  it("a shard whose retention drop fails stays unread: the next use reads it again and drops the stale records", async () => {
    const dir = tmp();
    let now = 1_000_000;
    await seed(dir, ["org:a"], { now: () => now });
    now += 40 * 86_400_000;
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)), now: () => now });
    await s.load();
    const be = (s as unknown as { backend: SqliteBackend }).backend;
    const commit = be.commit.bind(be);
    let fail = true;
    be.commit = (shard, c) => {
      if (fail) throw new Error("disk busy");
      return commit(shard, c);
    };
    await expect(s.runQueryLocally(req("org:a"))).rejects.toThrow("disk busy");
    const inner = s as unknown as { records: Map<string, unknown>; refs: Map<string, number>; unloaded: Set<string> };
    // Nothing of it stayed in memory: not its records, not their row counts.
    expect(inner.unloaded.has("org:a")).toBe(true);
    expect(inner.records.size).toBe(0);
    expect(inner.refs.size).toBe(0);
    fail = false;
    expect((await s.runQueryLocally(req("org:a")))!.value).toEqual([]);
    expect(inner.unloaded.has("org:a")).toBe(false);
    expect(inner.records.size).toBe(0);
    expect(inner.refs.size).toBe(0);
    await s.close();
  });
});

describe("empty shard databases go; new ones vacuum incrementally", () => {
  const files = (dir: string) => readdirSync(dir).filter((f) => f.endsWith(".db")).sort();
  const autoVacuum = (path: string) => {
    const d = createNodeSqliteDriver(path);
    try {
      return Number(d.exec(`PRAGMA auto_vacuum`).rows[0]!.auto_vacuum);
    } finally {
      d.close?.();
    }
  };

  it("a shard left with nothing has its database deleted (and comes back when written again)", async () => {
    const dir = tmp();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hi" });
    const list = srv.q("messages:list", { channel: "a" });
    const removed: string[] = [];
    const s = sqliteStorage({
      schema,
      queries: offlineQueries,
      name: "m",
      open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)),
      remove: (n) => (removed.push(n), rmSync(join(dir, `${n}.db`), { force: true })),
    });
    await s.load();
    await s.applyPatch(upd("org:1", list));
    await s.applyPatch(upd("org:2", list));
    // org:2 has a pending mutation: it stays even when it holds nothing else.
    await s.persistPending.put({ mid: "x", shard: "org:2", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
    expect(files(dir)).toHaveLength(3);
    await s.clear();
    expect(removed).toHaveLength(1);
    expect(files(dir)).toHaveLength(2);
    // Written again: a new database, under the same name.
    await s.applyPatch(upd("org:1", list, 2));
    expect(files(dir)).toHaveLength(3);
    expect((await s.runQueryLocally(req("org:1")))!.value).toEqual(list);
    await s.close();
    // Without `remove`, empty databases stay.
    const dir2 = tmp();
    const s2 = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: (n) => createNodeSqliteDriver(join(dir2, `${n}.db`)) });
    await s2.load();
    await s2.applyPatch(upd("org:1", list));
    await s2.clear();
    expect(files(dir2)).toHaveLength(2);
    await s2.close();
  });

  it("a cleanup that fails after the commit does not fail the commit, and leaves the shard registered and usable", async () => {
    const dir = tmp();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hi" });
    const list = srv.q("messages:list", { channel: "a" });
    let breakAt: RegExp | null = null;
    const open = (n: string): SqlDriver & { close?(): void } => {
      const d = createNodeSqliteDriver(join(dir, `${n}.db`));
      return {
        exec: (sql, ...p) => {
          if (breakAt?.test(sql)) throw new Error(`broken: ${sql}`);
          return d.exec(sql, ...p);
        },
        transaction: (f) => d.transaction(f),
        close: () => d.close?.(),
      };
    };
    const removed: string[] = [];
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, remove: (n) => (removed.push(n), rmSync(join(dir, `${n}.db`), { force: true })) });
    await s.load();
    const be = (s as unknown as { backend: SqliteBackend }).backend;
    const known = (be as unknown as { known: Map<string, string> }).known;
    // (Its file goes first. Where the list keeps the shard then, its next use makes a new file.)
    for (const [step, gone] of [[/SELECT 1 FROM "_ember_local_log"/, 0], [/DELETE FROM "_ember_local_shards"/, 1]] as const) {
      await s.applyPatch(upd("org:1", list));
      breakAt = step;
      // The drop commits; the cleanup after it fails: the commit still succeeds.
      await expect(s.clear()).resolves.toBeUndefined();
      breakAt = null;
      expect(removed).toHaveLength(gone);
      expect(known.has("org:1")).toBe(true);
      expect((await s.runQueryLocally(req("org:1")))!.value).toEqual([]);
    }
    // Usable again, and removed by the next cleanup that works.
    await s.applyPatch(upd("org:1", list, 2));
    expect((await s.runQueryLocally(req("org:1")))!.value).toEqual(list);
    await s.clear();
    expect(removed).toHaveLength(2);
    expect(known.has("org:1")).toBe(false);
    await s.close();
  });

  it.each(["WAL", "DELETE"].flatMap((j) => [[j, "first uses it then"], [j, "has used it before"]] as const))("what a tab stores in a shard that another one cleared since is in a file on the list (%s, it %s)", async (journal, use) => {
    const dir = tmp();
    const make = async () => {
      const open = (n: string) => {
        const d = createNodeSqliteDriver(join(dir, `${n}.db`));
        d.exec(`PRAGMA journal_mode = ${journal}`);
        return d;
      };
      const remove = (n: string) => {
        for (const x of ["", ...SQLITE_COMPANIONS]) rmSync(join(dir, `${n}.db${x}`), { force: true });
      };
      const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, remove, maxOpenShards: 1 });
      await s.load();
      return s;
    };
    const rows = [{ _id: "messages_01HZY3Q8W5ABCDEFGHJKMNPQ01", _creationTime: 1, channel: "a", body: "latersecret" }];
    const told = () => readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes("latersecret"));
    const a = await make();
    await a.applyPatch(upd("org:1", rows));
    // It reads the list as it starts, and first uses the shard after the other one has cleared it.
    const b = await make();
    if (use === "has used it before") {
      await b.runQueryLocally(req("org:1"));
      // (Another one is opened in its place.)
      await b.applyPatch(upd("org:2", []));
    }
    await a.clear();
    expect(files(dir)).toEqual(["m.db"]);
    await b.applyPatch(upd("org:1", rows, 2));
    expect(told()).not.toEqual([]);
    await b.close();
    await a.close();
    const c = await make();
    await c.clear();
    expect(told()).toEqual([]);
    expect(files(dir)).toEqual(["m.db"]);
    await c.close();
  });

  const DRIVERS = { node: (path: string) => createNodeSqliteDriver(path), expo: (path: string) => expoSqliteDriver(new NodeExpoDatabase(path)) };
  describe.each(["WAL", "DELETE", "PERSIST"].flatMap((j) => (["node", "expo"] as const).map((d) => [j, d] as const)))("another connection has the main database (%s, the driver of %s)", (journal, which) => {
    const device = async (maxOpenShards = 8) => {
      const dir = tmp();
      const open = (n: string) => {
        const d = DRIVERS[which](join(dir, `${n}.db`));
        d.exec(`PRAGMA journal_mode = ${journal}`);
        return d;
      };
      const remove = (n: string) => ["", ...SQLITE_COMPANIONS].forEach((x) => rmSync(join(dir, `${n}.db${x}`), { force: true }));
      const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, remove, maxOpenShards });
      await s.load();
      const put = (mid: string) => s.persistPending.put({ mid, shard: "org:9", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
      const queue = () => {
        const d = createNodeSqliteDriver(join(dir, "m.db"));
        const mids = d.exec(`SELECT "mid" FROM "_ember_local_pending" ORDER BY "seq"`).rows.map((r) => r.mid);
        d.close?.();
        return mids;
      };
      return { s, put, queue, other: createNodeSqliteDriver(join(dir, "m.db")) };
    };

    it("which reads while clear() runs, or while mutations are stored: what is stored after it is on the disk", async () => {
      const { s, put, queue, other } = await device();
      await put("before");
      await s.applyPatch(upd("org:1", [{ _id: "messages_01HZY3Q8W5ABCDEFGHJKMNPQ01", _creationTime: 1, channel: "a", body: "x" }]));
      const reads = () => (other.exec("BEGIN"), other.exec(`SELECT * FROM "_ember_local_pending"`));
      reads();
      await s.clear();
      other.exec("COMMIT");
      await put("after clear");
      expect(queue()).toEqual(["before", "after clear"]);
      // Two at once are one transaction, whose commit fails (but for WAL). It must not stay open.
      reads();
      const batch = await Promise.allSettled([put("one"), put("two")]);
      other.exec("COMMIT");
      const stored = batch.every((x) => x.status === "fulfilled");
      expect(stored).toBe(journal === "WAL");
      await put("last");
      expect(queue()).toEqual(["before", "after clear", ...(stored ? ["one", "two"] : []), "last"]);
      other.close?.();
      await s.close();
    });

    it("for itself: a shard that is on the list is read all the same", async () => {
      const { s, other } = await device(1);
      const rows = [{ _id: "messages_01HZY3Q8W5ABCDEFGHJKMNPQ01", _creationTime: 1, channel: "a", body: "x" }];
      await s.applyPatch(upd("org:1", rows));
      await s.applyPatch(upd("org:2", rows));
      other.exec("BEGIN EXCLUSIVE");
      expect((await s.runQueryLocally(req("org:1")))!.value).toEqual(rows);
      other.exec("ROLLBACK");
      other.close?.();
      await s.close();
    });
  });

  it.each(["WAL", "DELETE"])("a file that cannot be deleted while another connection writes to the main database: the next clear() finds it (#1169, %s)", async (journal) => {
    const dir = tmp();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "firstsecret" });
    let stuck = true;
    const remove = (n: string) => {
      if (stuck) throw new Error("EPERM");
      for (const x of ["", ...SQLITE_COMPANIONS]) rmSync(join(dir, `${n}.db${x}`), { force: true });
    };
    const open = (n: string) => {
      const d = createNodeSqliteDriver(join(dir, `${n}.db`));
      d.exec(`PRAGMA journal_mode = ${journal}`);
      return d;
    };
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, remove, maxQueries: 1 });
    await s.load();
    const told = () => readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes("firstsecret"));
    const other = createNodeSqliteDriver(join(dir, "m.db"));
    await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
    other.exec("BEGIN IMMEDIATE");
    await s.clear();
    other.exec("ROLLBACK");
    await s.clear();
    expect(told()).toEqual([]);
    // An eviction does not write the file anew, but the shard stays on the list as well.
    await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" }), 2));
    await s.applyPatch(upd("org:2", [], 1));
    expect(told()).not.toEqual([]);
    expect((await s.runQueryLocally(req("org:1")))?.value ?? []).toEqual([]);
    stuck = false;
    await s.clear();
    expect(told()).toEqual([]);
    expect(files(dir)).toEqual(["m.db"]);
    other.close?.();
    await s.close();
  });

  describe("clear() where a shard's file is damaged (#1012)", () => {
    /** A device with a value in two shards and a mutation that waits, whose app starts again after `harm` was done to org:1's file. */
    const device = async (harm: (path: string) => void, o: { remove?: boolean } = {}) => {
      const dir = tmp();
      const srv = engineServer();
      srv.m("messages:send", { channel: "a", body: "a secret" });
      const list = srv.q("messages:list", { channel: "a" });
      const make = () =>
        sqliteStorage({
          schema,
          queries: offlineQueries,
          name: "m",
          open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)),
          ...(o.remove === false ? {} : { remove: (n: string) => rmSync(join(dir, `${n}.db`)) }),
        });
      const before = make();
      await before.load();
      await before.applyPatch(upd("org:1", list));
      const [path] = files(dir).filter((f) => f !== "m.db").map((f) => join(dir, f));
      await before.applyPatch(upd("org:2", list));
      await before.persistPending.put({ mid: "x", shard: "org:1", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
      await before.close();
      harm(path!);
      const s = make();
      await s.load();
      return { s, list, make, damaged: path!, left: () => files(dir).filter((f) => f !== "m.db").map((f) => join(dir, f)) };
    };
    const noDatabase = (path: string) => writeFileSync(path, "not a database".repeat(1000));
    /** The header is as it was: it opens, and the first look into a table fails. */
    const badPages = (path: string) => {
      const bytes = readFileSync(path);
      writeFileSync(path, bytes.fill(0xff, 4096));
    };

    it.each([
      ["it is no database", noDatabase],
      ["its pages are", badPages],
    ])("%s: the file goes, what waits stays, and the shard is stored again", async (_, harm) => {
      const { s, list, make, damaged, left } = await device(harm);
      await s.clear();
      expect(left()).toEqual([]);
      expect((s as unknown as { backend: SqliteBackend }).backend.storedShards()).toEqual([]);
      expect((await s.persistPending.load()).map((r) => r.mid)).toEqual(["x"]);
      await s.applyPatch(upd("org:1", list, 2));
      expect(left()).toEqual([damaged]);
      await s.close();
      const again = make();
      await again.load();
      expect((await again.runQueryLocally(req("org:1")))!.value).toEqual(list);
      await again.clear();
      await again.close();
    });

    it("without `remove` it stays, and a read never deletes it", async () => {
      const { s, damaged, left } = await device(noDatabase, { remove: false });
      await expect(s.clear()).rejects.toThrow("file is not a database");
      expect(left()).toContain(damaged);
      await s.close();
      const other = await device(noDatabase);
      await expect(other.s.runQueryLocally(req("org:1"))).rejects.toThrow("file is not a database");
      expect(other.left()).toContain(other.damaged);
      await other.s.close();
    });

    it("one that another connection is writing to is not damaged: it stays, and the next clear() empties it", async () => {
      const { s, damaged, left } = await device(() => undefined);
      const other = createNodeSqliteDriver(damaged);
      other.exec("BEGIN EXCLUSIVE");
      await expect(s.clear()).rejects.toThrow("database is locked");
      expect(left()).toEqual([damaged]);
      other.exec("ROLLBACK");
      other.close?.();
      await s.clear();
      expect((await s.runQueryLocally(req("org:1")))?.value ?? []).toEqual([]);
      await s.close();
    });

    it("a file that cannot be deleted: it says so, and the next clear() tries again", async () => {
      const { s, make, damaged, left } = await device(noDatabase);
      const be = (s as unknown as { backend: { removeDb(n: string): void } }).backend;
      const remove = be.removeDb;
      be.removeDb = (n) => {
        if (damaged.includes(n)) throw new Error("in use");
        remove(n);
      };
      await expect(s.clear()).rejects.toThrow("in use");
      expect(left()).toEqual([damaged]);
      be.removeDb = remove;
      await s.close();
      // Also after a start: the shard is still in the list.
      const next = make();
      await next.load();
      await next.clear();
      expect(left()).toEqual([]);
      await next.close();
    });

    it("one that is open and cannot be emptied is closed before its file goes, and opened as a new one", async () => {
      const dir = tmp();
      const srv = engineServer();
      srv.m("messages:send", { channel: "a", body: "a secret" });
      const list = srv.q("messages:list", { channel: "a" });
      const events: string[] = [];
      let malformed = false;
      const make = () =>
        sqliteStorage({
          schema,
          queries: offlineQueries,
          name: "m",
          open: (n) => {
            const d = createNodeSqliteDriver(join(dir, `${n}.db`));
            if (n === "m") return d;
            return {
              exec: (sql, ...p) => {
                if (malformed && /^DELETE/.test(sql)) throw new Error("database disk image is malformed");
                return d.exec(sql, ...p);
              },
              transaction: (f) => d.transaction(f),
              close: () => (events.push("close"), d.close?.()),
            };
          },
          remove: (n) => (events.push("remove"), rmSync(join(dir, `${n}.db`))),
        });
      const s = make();
      await s.load();
      await s.applyPatch(upd("org:1", list));
      malformed = true;
      await s.clear();
      expect(events).toEqual(["close", "remove"]);
      malformed = false;
      await s.applyPatch(upd("org:1", list, 2));
      await s.close();
      const next = make();
      await next.load();
      expect((await next.runQueryLocally(req("org:1")))!.value).toEqual(list);
      await next.close();
    });
  });

  describe("clear() leaves no text of a shard in the bytes of a file that stays (#1132)", () => {
    const WORDS = ["firstsecret", "latersecret"];
    const mutation = (shard: string, mid = "x") => ({ mid, shard, fn: "messages:send", args: {}, createdAt: 1, identity: null }) as never;
    const device = async (journal: string, o: { then?: string; remove?: (path: string) => void; waits?: string; onExec?: (sql: string, path: string) => void } = {}) => {
      const dir = tmp();
      const modes: string[] = [];
      const make = (mode = journal) =>
        sqliteStorage({
          schema,
          queries: offlineQueries,
          name: "m",
          open: (n) => {
            const d = createNodeSqliteDriver(join(dir, `${n}.db`));
            const [name, exclusive] = mode.split(" ");
            if (exclusive) d.exec(`PRAGMA locking_mode = EXCLUSIVE`);
            d.exec(`PRAGMA journal_mode = ${name}`);
            if (n !== "m") modes.push(name!.toLowerCase());
            return { exec: (sql, ...p) => (n !== "m" && o.onExec?.(sql, join(dir, `${n}.db`)), d.exec(sql, ...p)), transaction: (f) => d.transaction(f), close: () => d.close?.() };
          },
          ...(o.remove ? { remove: (n: string) => o.remove!(join(dir, `${n}.db`)) } : {}),
        });
      let s = make();
      await s.load();
      const srv = engineServer();
      for (let i = 0; i < 40; i++) srv.m("messages:send", { channel: "a", body: `firstsecret ${i} ${"x".repeat(300)}` });
      await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
      // Rows that went before `clear()` are in free pages of the file.
      for (let i = 0; i < 40; i++) srv.m("messages:send", { channel: "b", body: `latersecret ${i} ${"x".repeat(300)}` });
      await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "b" }), 2));
      await s.persistPending.put(mutation(o.waits ?? "org:1"));
      if (o.then) {
        await s.close();
        s = make(o.then);
        await s.load();
      }
      const be = (s as unknown as { backend: { shard(n: string): { driver: SqlDriver }; storedShards(): string[] } }).backend;
      /** The files of the shard with such a word in their bytes, while the store is open. */
      const told = () =>
        readdirSync(dir)
          .filter((x) => !x.startsWith("m.db"))
          .flatMap((f) => WORDS.filter((w) => readFileSync(join(dir, f)).includes(w)).map((w) => `${w} in ${f.replace(/^m-\w+/, "")}`));
      const mode = () => [be.shard("org:1").driver.exec("PRAGMA journal_mode").rows[0]!.journal_mode, modes.at(-1)];
      const usable = async () => {
        const list = srv.q("messages:list", { channel: "a" });
        await s.applyPatch(upd("org:1", list, 3));
        expect((await s.runQueryLocally(req("org:1")))!.value).toEqual(list);
        const args = { q: "firstsecret" };
        const found = await s.runQueryLocally({ shard: "org:1", fn: "messages:search", args, argsJson: JSON.stringify(args), identity: null });
        expect((found!.value as unknown[]).length).toBeGreaterThan(0);
        expect((await s.persistPending.load()).map((x) => x.mid)).toEqual(["x"]);
        await s.close();
      };
      return { s, told, mode, usable, listed: () => be.storedShards(), left: () => files(dir).filter((f) => f !== "m.db").length };
    };
    const removeAll = (p: string) => ["", ...SQLITE_COMPANIONS].forEach((x) => rmSync(p + x, { force: true }));

    const JOURNALS = ["WAL", "DELETE", "TRUNCATE", "PERSIST", "MEMORY", "DELETE EXCLUSIVE", "PERSIST EXCLUSIVE", "WAL EXCLUSIVE", "PERSIST, then MEMORY", "PERSIST, then WAL", "WAL, then PERSIST"];
    const WHY = ["a mutation waits", "nothing deletes files", "the file cannot be deleted"] as const;
    it.each(JOURNALS.flatMap((j) => WHY.map((why) => [j, why] as const)))("%s; %s", async (journals, why) => {
      const [journal, then] = journals.split(", then ");
      let stuck = why === "the file cannot be deleted";
      const asked: string[] = [];
      const remove = (p: string) => {
        asked.push(p);
        if (stuck) throw new Error("EPERM");
        removeAll(p);
      };
      const { s, told, mode, left, listed, usable } = await device(journal!, {
        ...(then ? { then } : {}),
        ...(why === "nothing deletes files" ? {} : { remove }),
        ...(why === "a mutation waits" ? {} : { waits: "org:9" }),
      });
      for (const w of WORDS) expect(told().join()).toContain(w);
      await s.clear();
      expect([told(), left(), listed()]).toEqual([[], 1, ["org:1"]]);
      expect(asked).toHaveLength(stuck ? 1 : 0);
      const [now, own] = mode();
      expect(now).toBe(own);
      stuck = false;
      // It is in the list of shards still: the next one deletes it, if that works by then.
      await s.clear();
      expect(left()).toBe(why === "the file cannot be deleted" ? 0 : 1);
      await usable();
    });

    it("expo-sqlite, which keeps its statements prepared and has the file in WAL mode", async () => {
      const dir = tmp();
      const s = expoSqliteStorage({ schema, queries: offlineQueries, name: "m", openDatabaseSync: (n) => new NodeExpoDatabase(join(dir, n)), deleteDatabaseSync: null });
      await s.load();
      const srv = engineServer();
      for (let i = 0; i < 40; i++) srv.m("messages:send", { channel: "a", body: `firstsecret ${i} ${"x".repeat(300)}` });
      await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
      const shard = () => readdirSync(dir).filter((f) => !f.startsWith("m.db"));
      const told = () => shard().filter((f) => readFileSync(join(dir, f)).includes("firstsecret"));
      expect(told()).not.toEqual([]);
      await s.clear();
      expect(told()).toEqual([]);
      expect(shard().length).toBeGreaterThan(0);
      await s.close();
    });

    it("another connection takes the file while it is written anew: clear() works, and the journal is in its own mode afterwards", async () => {
      let other: SqlDriver & { close?(): void } | undefined;
      const { s, mode, usable } = await device("PERSIST", {
        onExec: (sql, path) => {
          if (sql.startsWith("SELECT \"name\" FROM sqlite_master") && !other) (other = createNodeSqliteDriver(path)).exec("BEGIN EXCLUSIVE");
        },
      });
      await s.clear();
      expect(other).toBeDefined();
      other!.exec("ROLLBACK");
      other!.close?.();
      expect(mode()).toEqual(["persist", "persist"]);
      await usable();
    });

    it.each(["WAL", "DELETE", "PERSIST"])("a disk that is full by then: clear() works as it did, and the next one takes the rest (%s)", async (journal) => {
      let full = false;
      const { s, told, listed, usable } = await device(journal, {
        onExec: (sql) => {
          if (full && /^(VACUUM|PRAGMA|INSERT INTO "\w+__\w+")/.test(sql)) throw new Error("database or disk is full");
        },
      });
      full = true;
      await s.clear();
      expect((await s.runQueryLocally(req("org:1")))!.value).toEqual([]);
      expect([told().length > 0, listed()]).toEqual([true, ["org:1"]]);
      full = false;
      await s.clear();
      expect(told()).toEqual([]);
      await usable();
    });

    /** What 0.13.5 deletes and takes off the list, and when: its `removeIfEmpty`, check by check and in the same order, and nothing written anew. */
    const asBefore = (be: any): void => {
      be.scrub = () => undefined;
      be.removeIfEmpty = (shard: string, s: any): boolean => {
        const d = s.driver;
        const close = d.close?.bind(d);
        const dbName = be.known.get(shard);
        if (!be.removeDb || !close || !dbName) return false;
        try {
          const hasRow = (sql: string) => d.exec(sql).rows.length > 0;
          if (hasRow(`SELECT 1 FROM "_ember_local_queries" LIMIT 1`) || hasRow(`SELECT 1 FROM "_ember_local_log" LIMIT 1`)) return false;
          for (const t of Object.keys(be.schema.manifest.tables)) if (hasRow(`SELECT 1 FROM "${t}" LIMIT 1`)) return false;
          for (const r of be.db.exec(`SELECT "record" FROM "_ember_local_pending"`).rows) if (JSON.parse(String(r.record)).shard === shard) return false;
        } catch {
          return false;
        }
        try {
          close();
        } catch {
          return false;
        }
        be.shards.delete(shard);
        be.prepared.delete(shard);
        try {
          be.db.exec(`DELETE FROM "_ember_local_shards" WHERE "shard" = ?`, shard);
        } catch {
          return false;
        }
        be.known.delete(shard);
        be.freed.delete(dbName);
        try {
          be.removeDb(dbName);
        } catch {
          /* left on disk */
        }
        return true;
      };
    };
    /** Two tabs on one folder, each with a connection of its own. All that they do to files and to the list goes to `log`. */
    const twoTabs = (journal: string, before: boolean) => {
      const dir = tmp();
      const log: string[] = [];
      const open = (n: string) => {
        const d = createNodeSqliteDriver(join(dir, `${n}.db`));
        d.exec(`PRAGMA journal_mode = ${journal}`);
        return d;
      };
      const make = async () => {
        const o = { schema, queries: offlineQueries, name: "m" };
        const be = new SqliteBackend(schema, open, "m", { remove: (n) => (log.push(`deleted ${n}`), removeAll(join(dir, `${n}.db`))) });
        if (before) asBefore(be);
        const s = createOfflineStorage(be, o);
        await s.load();
        return s;
      };
      /** The list of shards, the queue, and what each file on the disk holds, asked with a connection of its own. */
      const state = () => {
        const ask = (file: string, sql: string) => {
          const d = createNodeSqliteDriver(file);
          try {
            return d.exec(sql).rows.map((r) => Object.values(r).join(" "));
          } catch (e) {
            return [String((e as Error).message)];
          } finally {
            d.close?.();
          }
        };
        const main = join(dir, "m.db");
        return [
          ask(main, `SELECT "shard", "db" FROM "_ember_local_shards" ORDER BY "shard"`),
          ask(main, `SELECT "mid" FROM "_ember_local_pending" ORDER BY "mid"`),
          ...files(dir).filter((f) => f !== "m.db").map((f) => [f, ...ask(join(dir, f), `SELECT "body" FROM "messages" ORDER BY "_id"`), ...ask(join(dir, f), `SELECT "key" FROM "_ember_local_queries" ORDER BY "key"`)]),
        ];
      };
      return { dir, log, make, state };
    };
    const value = (shard: string, n: number, version: number) => upd(shard, [{ _id: `messages_01HZY3Q8W5ABCDEFGHJKMNPQ0${n}`, _creationTime: n, channel: "a", body: `text of ${shard} ${version}` }], version);

    it("two tabs that store, queue, clear, close and open again: the same files are deleted, and the same shards leave the list, as before", async () => {
      const count = { deleted: 0, stays: 0 };
      for (let seed = 1; seed <= 60; seed++) {
        const run = async (before: boolean) => {
          const r = prng(seed);
          const t = twoTabs(seed % 2 ? "WAL" : "DELETE", before);
          const tabs = [await t.make(), await t.make()];
          for (let i = 1; i <= 25; i++) {
            const at = Math.floor(r() * 2);
            const [what, shard, n] = [r(), `org:${1 + Math.floor(r() * 2)}`, 1 + Math.floor(r() * 3)];
            const tab = tabs[at]!;
            const step = what < 0.4 ? "store" : what < 0.52 ? "queue" : what < 0.62 ? "sent" : what < 0.85 ? "clear" : "open again";
            t.log.push(`${i}: tab ${at}, ${step} ${shard}`);
            try {
              if (step === "store") await tab.applyPatch(value(shard, n, i));
              else if (step === "queue") await tab.persistPending.put(mutation(shard, `x${n}`));
              else if (step === "sent") await tab.persistPending.remove(`x${n}`);
              else if (step === "clear") await tab.clear();
              else {
                await tab.close();
                tabs[at] = await t.make();
              }
            } catch (e) {
              t.log.push(`failed: ${(e as Error).message}`);
            }
            t.log.push(JSON.stringify(t.state()));
          }
          for (const tab of tabs) await tab.close().catch(() => undefined);
          const last = await t.make();
          await last.clear();
          await last.close();
          t.log.push(JSON.stringify(t.state()));
          return t.log;
        };
        const [now, before] = [await run(false), await run(true)];
        expect(now, `seed ${seed}`).toEqual(before);
        count.deleted += now.filter((x) => x.startsWith("deleted")).length;
        count.stays += now.filter((x, i) => / clear /.test(x) && !now[i + 1]!.startsWith("deleted")).length;
      }
      expect(Math.min(count.deleted, count.stays)).toBeGreaterThan(50);
    }, 60_000);

    it.each(["WAL", "DELETE"])("a tab that knew the shard before another one cleared it, with a mutation that waits: what it stores then is in a listed shard, and the next clear() finds it (%s)", async (journal) => {
      const t = twoTabs(journal, false);
      const a = await t.make();
      await a.applyPatch(value("org:1", 1, 1));
      await a.persistPending.put(mutation("org:1"));
      const b = await t.make();
      await a.clear();
      await a.close();
      await b.applyPatch(value("org:1", 2, 2));
      await b.close();
      expect(readdirSync(t.dir).some((f) => readFileSync(join(t.dir, f)).includes("text of org:1 2"))).toBe(true);
      const c = await t.make();
      await c.clear();
      expect((c as unknown as { backend: SqliteBackend }).backend.storedShards()).toEqual(["org:1"]);
      expect(readdirSync(t.dir).filter((f) => readFileSync(join(t.dir, f)).includes("text of org:1"))).toEqual([]);
      expect((await c.persistPending.load()).map((x) => x.mid)).toEqual(["x"]);
      await c.close();
      expect(t.log).toEqual([]);
    });
  });

  describe("after clear() the files hold no text but that of the mutations that wait", () => {
    const messages = () => defineTable({ channel: v.string(), body: v.string() }).index("by_channel", ["channel"]);
    const drafts = () => defineTable({ note: v.string() }).searchIndex("search_note", { searchField: "note" });
    const before = defineSchema({ tables: { messages: messages(), drafts: drafts() } });
    const DOC = "_01HZY3Q8W5ABCDEFGHJKMNPQ0";
    const pending = (mid: string, text: string) => ({ mid, shard: "org:1", fn: "messages:send", args: { text }, createdAt: 1, identity: null }) as never;
    const values = (version = 1) => upd("org:1", [
      { _id: `messages${DOC}1`, _creationTime: 1, channel: "groupsecret", body: "bodysecret" },
      { _id: `drafts${DOC}2`, _creationTime: 2, note: "gonesecret" },
    ], version);
    /** Storages on one folder; the shard's file stays, since nothing deletes files. */
    const folder = (journal: string) => {
      const dir = tmp();
      const make = async (s: LocalSchema) => {
        const store = sqliteStorage({
          schema: s as typeof schema,
          queries: offlineQueries,
          name: "m",
          open: (n) => {
            const d = createNodeSqliteDriver(join(dir, `${n}.db`));
            d.exec(`PRAGMA journal_mode = ${journal}`);
            return d;
          },
        });
        await store.load();
        return store;
      };
      const told = () => ["bodysecret", "groupsecret", "gonesecret", "sentsecret", "waitsecret"].filter((w) => readdirSync(dir).some((f) => readFileSync(join(dir, f)).includes(w)));
      const shard = () => createNodeSqliteDriver(join(dir, files(dir).find((f) => f !== "m.db")!));
      return { dir, make, told, shard };
    };

    describe.each(["WAL", "DELETE", "PERSIST"])("%s", (journal) => {
      it("in the main database: of one that was sent nothing is left, and one that waits is there as it was", async () => {
        const { make, told, dir } = folder(journal);
        const s = await make(before);
        await s.persistPending.put(pending("sent", "sentsecret"));
        await s.persistPending.put(pending("waits", "waitsecret"));
        await s.persistPending.remove("sent");
        expect(told()).toEqual(["sentsecret", "waitsecret"]);
        await s.clear();
        expect(told()).toEqual(["waitsecret"]);
        await s.persistPending.put(pending("next", "x"));
        await s.close();
        const again = await make(before);
        expect((await again.persistPending.load()).map((x) => x.mid)).toEqual(["waits", "next"]);
        await again.close();
        const main = createNodeSqliteDriver(join(dir, "m.db"));
        // (The places in the queue are kept, and none is given twice.)
        expect(main.exec(`SELECT "seq" FROM "_ember_local_pending" ORDER BY "seq"`).rows.map((r) => r.seq)).toEqual([2, 3]);
        main.close?.();
      });

      it("of a table that left the schema, and one that an older version of the app, still open, does not know; a table that Ember did not make stays", async () => {
        const { make, told, shard } = folder(journal);
        const old = await make(before);
        await old.applyPatch(values());
        const file = shard();
        file.exec(`CREATE TABLE "mine" ("n" INTEGER PRIMARY KEY, "text" TEXT)`);
        file.exec(`INSERT INTO "mine" ("text") VALUES ('kept')`);
        file.close?.();
        const after = defineSchema({ tables: { messages: messages(), later: defineTable({ note: v.string() }) } });
        const s = await make(after);
        await s.applyPatch(upd("org:1", [{ _id: `later${DOC}3`, _creationTime: 3, note: "bodysecret" }], 2));
        expect(told()).toEqual(["bodysecret", "groupsecret", "gonesecret"]);
        // Each version of the app clears what the other one stored as well.
        await s.clear();
        expect(told()).toEqual([]);
        await s.applyPatch(upd("org:1", [{ _id: `later${DOC}3`, _creationTime: 3, note: "bodysecret" }], 3));
        expect(told()).toEqual(["bodysecret"]);
        await old.clear();
        expect(told()).toEqual([]);
        // And its own tables are there still.
        await old.applyPatch(values(4));
        expect(told()).toEqual(["bodysecret", "groupsecret", "gonesecret"]);
        await old.close();
        await s.clear();
        await s.close();
        const mine = shard();
        expect(mine.exec(`SELECT "text" FROM "mine"`).rows).toEqual([{ text: "kept" }]);
        mine.close?.();
      });

      it("of the groups of an aggregate that a later version of the schema has", async () => {
        const { make, told } = folder(journal);
        const old = await make(before);
        await old.applyPatch(values());
        await old.close();
        const later = defineSchema({ tables: { messages: messages().aggregate("per_channel", { by: ["channel"], max: ["body"] }), drafts: drafts() } });
        const s = await make(later);
        // (Its first use migrates the shard, and fills the aggregate.)
        await s.runQueryLocally(req("org:1"));
        await s.clear();
        expect(told()).toEqual([]);
        await s.close();
      });

      it("of the groups that a newer version stored, where an older one that is open still clears", async () => {
        const { make, told } = folder(journal);
        const old = await make(before);
        await old.applyPatch(values());
        const s = await make(defineSchema({ tables: { messages: messages().aggregate("per_channel", { by: ["channel"], max: ["body"] }), drafts: drafts() } }));
        await s.runQueryLocally(req("org:1"));
        await old.clear();
        expect(told()).toEqual([]);
        await old.close();
        await s.close();
      });
    });

    it("a table that the app made under the name of one that left the schema keeps its rows", async () => {
      const { make, shard } = folder("WAL");
      const old = await make(before);
      await old.applyPatch(values());
      await old.close();
      const after = defineSchema({ tables: { messages: messages() } });
      const s = await make(after);
      await s.runQueryLocally(req("org:1"));
      const file = shard();
      file.exec(`DROP TABLE "drafts__search_note"`);
      file.exec(`DROP TABLE "drafts"`);
      file.exec(`CREATE TABLE "drafts" ("mine" TEXT)`);
      file.exec(`INSERT INTO "drafts" VALUES ('kept')`);
      await s.clear();
      expect(file.exec(`SELECT "mine" FROM "drafts"`).rows).toEqual([{ mine: "kept" }]);
      file.close?.();
      await s.close();
    });

    // `VACUUM` gives the rows of a table without an INTEGER PRIMARY KEY other rowids, and an index of the app points at those.
    it.each([
      ["the main database", (dir: string) => join(dir, "m.db")],
      ["a shard's", (dir: string) => join(dir, files(dir).find((f) => f !== "m.db")!)],
    ] as const)("the app's own full-text index in the file of %s finds what it found, and has no row that it left out", async (_, path) => {
      const { make, told, dir } = folder("WAL");
      const s = await make(before);
      await s.applyPatch(values());
      const app = createNodeSqliteDriver(path(dir));
      app.exec(`CREATE TABLE "notes" ("t" TEXT)`);
      app.exec(`CREATE VIRTUAL TABLE "notes_fts" USING fts5("t", content='notes', content_rowid='rowid')`);
      for (const [i, t] of ["one", "two", "three", "hidden"].entries()) {
        app.exec(`INSERT INTO "notes" ("rowid", "t") VALUES (?, ?)`, i + 1, t);
        if (t !== "hidden") app.exec(`INSERT INTO "notes_fts" ("rowid", "t") VALUES (?, ?)`, i + 1, t);
      }
      app.exec(`INSERT INTO "notes_fts" ("notes_fts", "rowid", "t") VALUES ('delete', 1, 'one')`);
      app.exec(`DELETE FROM "notes" WHERE "rowid" = 1`);
      await s.clear();
      await s.clear();
      const find = (word: string) => app.exec(`SELECT "t" FROM "notes_fts" WHERE "notes_fts" MATCH ?`, word).rows.map((r) => r.t);
      expect(["one", "two", "three", "hidden"].map(find)).toEqual([[], ["two"], ["three"], []]);
      expect((await s.runQueryLocally(req("org:1")))?.value ?? []).toEqual([]);
      if (path(dir).endsWith("m.db")) expect(told()).toEqual([]);
      app.close?.();
      await s.close();
    });

    it("another connection that has the main database is waited for once, not at each statement", async () => {
      const dir = tmp();
      const tried: string[] = [];
      let held = false;
      const s = sqliteStorage({
        schema,
        queries: offlineQueries,
        name: "m",
        open: (n) => {
          const d = createNodeSqliteDriver(join(dir, `${n}.db`));
          return {
            exec: (sql, ...p) => {
              if (held && !/^(SELECT|PRAGMA journal_mode$)/.test(sql)) {
                tried.push(sql);
                throw new Error("database is locked");
              }
              return d.exec(sql, ...p);
            },
            transaction: (f) => d.transaction(f),
            close: () => d.close?.(),
          };
        },
      });
      await s.load();
      held = true;
      await s.clear();
      // (The second gives the journal its own mode back.)
      expect(tried).toEqual(["PRAGMA journal_mode = TRUNCATE", "PRAGMA journal_mode = delete"]);
      held = false;
      await s.close();
    });

    it("a main database that another connection writes to: clear() works, and the next one takes the rest", async () => {
      const { make, told, dir } = folder("DELETE");
      const s = await make(before);
      await s.persistPending.put(pending("sent", "sentsecret"));
      await s.persistPending.remove("sent");
      const other = createNodeSqliteDriver(join(dir, "m.db"));
      other.exec("BEGIN IMMEDIATE");
      await s.clear();
      expect(told()).toEqual(["sentsecret"]);
      other.exec("ROLLBACK");
      other.close?.();
      await s.clear();
      expect(told()).toEqual([]);
      await s.close();
    });
  });

  it("a new version of the schema that resets a shard keeps the queue of a storage whose main database is in the same file", async () => {
    const dir = tmp();
    const make = async (name: string, s: LocalSchema = schema) => {
      const store = sqliteStorage({ schema: s as typeof schema, queries: offlineQueries, name, open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)) });
      await store.load();
      return store;
    };
    const first = await make("m");
    await first.applyPatch(upd("org:1", [{ _id: "messages_01HZY3Q8W5ABCDEFGHJKMNPQ01", _creationTime: 1, channel: "a", body: "x" }]));
    await first.close();
    const name = files(dir).find((f) => f !== "m.db")!.replace(/\.db$/, "");
    const other = await make(name);
    await other.persistPending.put({ mid: "x", shard: "org:1", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
    await other.close();
    const later = await make("m", defineSchema({ tables: { ...schema.tables, messages: defineTable({ channel: v.number(), body: v.number() }) } }));
    expect((later as unknown as { backend: SqliteBackend }).backend.openShard("org:1").queries).toEqual([]);
    await later.close();
    const again = await make(name);
    expect((await again.persistPending.load()).map((x) => x.mid)).toEqual(["x"]);
    await again.close();
  });

  it("new databases use auto_vacuum = INCREMENTAL; one created before keeps its mode", async () => {
    const dir = tmp();
    // A database from before: tables already there with auto_vacuum NONE.
    const old = createNodeSqliteDriver(join(dir, "m.db"));
    old.exec(`CREATE TABLE "_ember_local_meta" ("k" TEXT PRIMARY KEY, "v" TEXT NOT NULL) STRICT`);
    old.close?.();
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "hi" });
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open: (n) => createNodeSqliteDriver(join(dir, `${n}.db`)) });
    await s.load();
    await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
    await s.close();
    const shards = files(dir).filter((f) => f !== "m.db");
    expect(files(dir)).toContain("m.db");
    expect(shards).toHaveLength(1);
    expect(autoVacuum(join(dir, "m.db"))).toBe(0);
    expect(autoVacuum(join(dir, shards[0]!))).toBe(2);
  });

  it("freed pages go back to the file system every VACUUM_EVERY commits that free them", async () => {
    const dir = tmp();
    const srv = engineServer();
    for (let i = 0; i < 400; i++) srv.m("messages:send", { channel: `c${i % 40}`, body: `m${i} ${"x".repeat(500)}` });
    const vacuums: string[] = [];
    const open = (n: string): SqlDriver & { close?(): void } => {
      const d = createNodeSqliteDriver(join(dir, `${n}.db`));
      return { exec: (sql, ...p) => (/incremental_vacuum/.test(sql) && vacuums.push(n), d.exec(sql, ...p)), transaction: (f) => d.transaction(f), close: () => d.close?.() };
    };
    const s = sqliteStorage({ schema, queries: offlineQueries, name: "m", open, maxQueries: 1 });
    await s.load();
    // Each new channel evicts the previous one (maxQueries 1): a commit that frees its rows, every time.
    for (let c = 0; c < VACUUM_EVERY + 2; c++) await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: `c${c % 40}` }), 1));
    // Only the shard that freed pages, once (the main database freed none).
    const shardDb = ((s as unknown as { backend: SqliteBackend }).backend as unknown as { known: Map<string, string> }).known.get("org:1");
    expect(vacuums).toEqual([shardDb]);
    const driver = ((s as unknown as { backend: SqliteBackend }).backend as unknown as { shards: Map<string, { driver: SqlDriver }> }).shards.get("org:1")!.driver;
    expect(Number(driver.exec(`PRAGMA freelist_count`).rows[0]!.freelist_count)).toBe(0);
    await s.close();
  });
});

describe("expo-sqlite", () => {
  it("clear() on a full disk takes the WAL too, which that close could not empty: up to 57 expo-sqlite deletes the one file it is given (#1012)", async () => {
    const dir = tmp();
    let [full, stuck] = [false, false];
    /** One whose disk is full: no statement runs, and the checkpoint of a close fails, so that SQLite leaves the WAL. */
    class Disk extends NodeExpoDatabase {
      constructor(private readonly path: string) {
        super(path);
      }
      override prepareSync(sql: string) {
        if (full && !this.path.endsWith("m.db")) throw new Error("database or disk is full");
        return super.prepareSync(sql);
      }
      override closeSync() {
        const wal = full ? readFileSync(`${this.path}-wal`) : null;
        super.closeSync();
        if (wal) for (const x of ["-wal", "-journal"]) writeFileSync(`${this.path}${x}`, wal);
      }
    }
    const s = expoSqliteStorage({
      schema,
      queries: offlineQueries,
      name: "m",
      openDatabaseSync: (n) => new Disk(join(dir, n)),
      deleteDatabaseSync: (n) => {
        if (!readdirSync(dir).includes(n)) throw new Error(`Database '${join(dir, n)}' not found`);
        if (stuck && n.endsWith("-wal")) throw new Error(`Unable to delete the database file for '${n}' database`);
        rmSync(join(dir, n));
      },
    });
    const left = () => readdirSync(dir).filter((f) => !/^m\.db/.test(f));
    const told = () => readdirSync(dir).filter((f) => readFileSync(join(dir, f)).includes("a secret"));
    const srv = engineServer();
    srv.m("messages:send", { channel: "a", body: "a secret" });
    await s.load();
    await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
    [full, stuck] = [true, true];
    const why = await s.clear().then(() => null, (e: Error) => e);
    expect([why?.message, (why?.cause as Error | undefined)?.message]).toEqual([expect.stringContaining("Unable to delete the database file"), "database or disk is full"]);
    expect(told()).toEqual([expect.stringMatching(/^m-\w+\.db-wal$/)]);
    stuck = false;
    await s.clear();
    expect([told(), left()]).toEqual([[], []]);
    await s.close();
  });

  it("one that is open elsewhere is refused by expo-sqlite, and keeps its WAL", async () => {
    const asked: string[] = [];
    const dir = tmp();
    const s = expoSqliteStorage({
      schema,
      queries: offlineQueries,
      name: "m",
      openDatabaseSync: (n) => new NodeExpoDatabase(join(dir, n)),
      deleteDatabaseSync: (n) => {
        asked.push(n);
        throw new Error(`Unable to delete database '${n}' that is currently open. Close it prior to deletion.`);
      },
    });
    await s.load();
    const srv = engineServer();
    await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
    const be = (s as unknown as { backend: SqliteBackend }).backend;
    // (`SQLITE_PROTOCOL`: another connection has the locks.)
    for (const why of ["locking protocol", "SQLITE_PROTOCOL: sqlite3 result code 15"]) expect([be.discard("org:1", new Error(why)), asked]).toEqual([false, []]);
    expect(() => be.discard("org:1", new Error("disk I/O error"))).toThrow("currently open");
    expect(asked).toEqual([expect.stringMatching(/^m-\w+\.db$/)]);
    await s.close();
  });

  it("prepares each statement once, and only the replica databases use synchronous = NORMAL", async () => {
    const srv = engineServer();
    for (let i = 0; i < 5; i++) srv.m("messages:send", { channel: "a", body: `m${i}` });
    const list = srv.q("messages:list", { channel: "a" }) as Array<Record<string, unknown>>;
    const dir = tmp();
    const dbs = new Map<string, NodeExpoDatabase>();
    const s = expoSqliteStorage({
      schema,
      queries: offlineQueries,
      name: "app",
      openDatabaseSync: (n) => {
        const d = new NodeExpoDatabase(join(dir, n));
        dbs.set(n, d);
        return d;
      },
    });
    await s.load();
    await s.applyPatch(upd("s:1", list, 1));
    const before = NodeExpoDatabase.prepared;
    for (let v = 2; v < 12; v++) await s.applyPatch(upd("s:1", list.map((d, i) => (i === v % 5 ? { ...d, body: `e${v}` } : d)), v));
    // Ten more commits of the same shapes: no statement prepared again.
    expect(NodeExpoDatabase.prepared - before).toBeLessThan(3);
    expect(dbs.get("app.db")!.pragmas).toEqual(["PRAGMA journal_mode = WAL"]);
    const shardDb = [...dbs.entries()].find(([n]) => n !== "app.db")![1];
    expect(shardDb.pragmas).toEqual(["PRAGMA journal_mode = WAL", "PRAGMA synchronous = NORMAL"]);
    await s.close();
  });
});
