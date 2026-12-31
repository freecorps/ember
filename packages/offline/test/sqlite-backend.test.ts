// The SQLite backends' connection handling (PR 3B-1): shard databases open on demand under an LRU bound (migrated once
// per session), expo-sqlite reuses prepared statements and relaxes fsync only where the server can resend the data.
import { chmodSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { stableStringify } from "@freecorps/ember-client";
import { defineSchema, defineTable, v, type LocalSchema, type SqlDriver } from "@freecorps/ember-server";
import { createNodeSqliteDriver } from "@freecorps/ember-server/testing";
import { engineServer, offlineQueries, schema } from "./app.ts";
import { NodeExpoDatabase } from "./backends.ts";
import { SQLITE_COMPANIONS, SqliteBackend, sqliteStorage, VACUUM_EVERY } from "../src/sqlite.ts";
import { expoSqliteStorage } from "../src/expo-sqlite.ts";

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
    // org:2 has a pending mutation: its file stays when its last value goes, and `clear()` takes it.
    await s.persistPending.put({ mid: "x", shard: "org:2", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
    expect(files(dir)).toHaveLength(3);
    const be = (s as unknown as { backend: SqliteBackend }).backend;
    const { queries } = be.openShard("org:2");
    be.commit("org:2", { drop: queries.map((x) => x.key), delete: (list as Array<{ _id: string }>).map((d) => ({ table: "messages", id: d._id })) });
    expect([removed, files(dir).length]).toEqual([[], 3]);
    await s.clear();
    expect(removed).toHaveLength(2);
    expect(files(dir)).toEqual(["m.db"]);
    expect((await s.persistPending.load()).map((x) => x.mid)).toEqual(["x"]);
    // Written again: a new database, under the same name.
    await s.applyPatch(upd("org:1", list, 2));
    expect(files(dir)).toHaveLength(2);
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
    for (const [step, went] of [[/SELECT 1 FROM "_ember_local_log"/, 0], [/DELETE FROM "_ember_local_shards"/, 1]] as const) {
      await s.applyPatch(upd("org:1", list));
      breakAt = step;
      // The drop commits; the cleanup after it fails: the commit still succeeds.
      await expect(s.clear()).resolves.toBeUndefined();
      breakAt = null;
      expect(removed).toHaveLength(went);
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

  describe("a storage whose name is that of another one's shard file: its queue is never deleted as a shard (#1132)", () => {
    const SHARD_FILE = "m-b3702fa4ac6dea6af712aa26"; // of org:1, in the storage "m"
    const mutation = (mid: string) => ({ mid, shard: "org:1", fn: "messages:send", args: {}, createdAt: 1, identity: null }) as never;
    const device = async (o: { first: "shard" | "storage"; onOpen?: (name: string) => void; onRemove?: () => void }) => {
      const dir = tmp();
      const srv = engineServer();
      srv.m("messages:send", { channel: "a", body: "a secret" });
      const list = srv.q("messages:list", { channel: "a" });
      const removed: string[] = [];
      const make = async (name: string, s: LocalSchema = schema) => {
        const store = sqliteStorage({
          schema: s as typeof schema,
          queries: offlineQueries,
          name,
          open: (n) => (o.onOpen?.(n), createNodeSqliteDriver(join(dir, `${n}.db`))),
          remove: (n) => (o.onRemove?.(), removed.push(n), rmSync(join(dir, `${n}.db`))),
        });
        await store.load();
        return store;
      };
      const steps = {
        shard: async () => {
          const s = await make("m");
          await s.applyPatch(upd("org:1", list));
          await s.persistPending.put(mutation("of m"));
          await s.close();
        },
        storage: async () => {
          if (o.first === "shard") {
            // As 0.13.5 did, which looked at nothing.
            const file = createNodeSqliteDriver(join(dir, `${SHARD_FILE}.db`));
            file.exec(`CREATE TABLE "_ember_local_meta" ("k" TEXT PRIMARY KEY, "v" TEXT NOT NULL) STRICT`);
            file.exec(`CREATE TABLE "_ember_local_pending" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "mid" TEXT NOT NULL UNIQUE, "record" TEXT NOT NULL) STRICT`);
            file.close?.();
          }
          const s = await make(SHARD_FILE);
          await s.persistPending.put(mutation("of the other"));
          await s.close();
        },
      };
      await steps[o.first]();
      await steps[o.first === "shard" ? "storage" : "shard"]();
      expect(files(dir)).toEqual([`${SHARD_FILE}.db`, "m.db"]);
      const waits = async (name: string) => {
        const s = await make(name);
        const mids = (await s.persistPending.load()).map((x) => x.mid);
        await s.close();
        return mids;
      };
      return { dir, list, make, removed, waits, both: async () => [await waits("m"), await waits(SHARD_FILE)] };
    };
    const BOTH = [["of m"], ["of the other"]];

    it.each(["shard", "storage"] as const)("clear(), and a shard that its last value leaves (made first: the %s)", async (first) => {
      const { make, removed, both } = await device({ first });
      const s = await make("m");
      await s.clear();
      expect((await s.runQueryLocally(req("org:1")))?.value ?? []).toEqual([]);
      await s.persistPending.remove("of m");
      const be = (s as unknown as { backend: SqliteBackend }).backend;
      be.commit("org:1", { drop: ["none"] });
      await s.persistPending.put(mutation("of m"));
      await s.close();
      expect([await both(), removed]).toEqual([BOTH, []]);
    });

    it.each(["closed", "open"])("a shard that cannot be emptied, and is %s: clear() says so", async (how) => {
      const { dir, make, removed, both } = await device({ first: "shard" });
      const s = await make("m");
      if (how === "open") await s.runQueryLocally(req("org:1"));
      const harm = createNodeSqliteDriver(join(dir, `${SHARD_FILE}.db`));
      harm.exec(`CREATE TRIGGER "harm" BEFORE DELETE ON "messages" BEGIN SELECT RAISE(ABORT, 'it cannot be emptied'); END`);
      harm.close?.();
      await expect(s.clear()).rejects.toThrow("it cannot be emptied");
      await s.close();
      expect([await both(), removed]).toEqual([BOTH, []]);
    });

    it.skipIf(process.getuid?.() === 0)("a file with no access for now: clear() says so, and it is there when the access is back", async () => {
      const { dir, make, removed, both } = await device({ first: "shard" });
      const s = await make("m");
      const path = join(dir, `${SHARD_FILE}.db`);
      chmodSync(path, 0o000);
      await expect(s.clear()).rejects.toThrow("unable to open database file");
      chmodSync(path, 0o600);
      await s.clear();
      await s.close();
      expect([await both(), removed]).toEqual([BOTH, []]);
    });

    it.each([
      ["disk I/O error", {}, false],
      ["Error code 14: unable to open database file", {}, false],
      ["database is locked", { errcode: 5 }, false],
      ["database or disk is full", { errcode: 13 }, false],
      ["SQLITE_IOERR: sqlite3 result code 10: disk I/O error", { resultCode: 10 }, false],
      ["some words", { errcode: 11 }, true],
      ["some words", { errcode: 779 }, true],
      ["SQLITE_CORRUPT: sqlite3 result code 11: some words", { resultCode: 11 }, true],
      ["Error code 26: file is not a database", {}, true],
      ["Error code 11: database disk image is malformed", {}, true],
    ])("a file that cannot be asked goes only where SQLite says that it is damaged: %s %j", async (message, code, goes) => {
      let fails = false;
      const { make, removed } = await device({
        first: "shard",
        onOpen: (n) => {
          if (fails && n === SHARD_FILE) throw Object.assign(new Error(message), code);
        },
      });
      const s = await make("m");
      fails = true;
      if (goes) await s.clear();
      else await expect(s.clear()).rejects.toThrow(message);
      expect(removed).toEqual(goes ? [SHARD_FILE] : []);
      await s.close();
    });

    it.each(["emptied", "discarded"])("one that is opened in the instant before the file goes is refused, and stores nothing in it (%s)", async (how) => {
      let refused: unknown;
      const dir = tmp();
      const open = (n: string) => createNodeSqliteDriver(join(dir, `${n}.db`));
      const other = () => sqliteStorage({ schema, queries: offlineQueries, name: SHARD_FILE, open });
      const backend = () => new SqliteBackend(schema, open, SHARD_FILE);
      const s = sqliteStorage({
        schema,
        queries: offlineQueries,
        name: "m",
        open,
        remove: (n) => {
          // (All of it up to the first `await`, as a second process would.)
          void backend().open().catch((e: unknown) => (refused = e));
          rmSync(join(dir, `${n}.db`));
        },
      });
      await s.load();
      await s.applyPatch(upd("org:1", []));
      if (how === "discarded") {
        const harm = open(SHARD_FILE);
        harm.exec(`CREATE TRIGGER "harm" BEFORE DELETE ON "_ember_local_queries" BEGIN SELECT RAISE(ABORT, 'it cannot be emptied'); END`);
        harm.close?.();
      }
      const again = other();
      await expect(again.load()).rejects.toThrow(`offline store: "${SHARD_FILE}" is the name of the file in which another storage keeps a shard: give this storage another name`);
      await s.clear();
      expect(String(refused)).toContain("give this storage another name");
      expect(existsSync(join(dir, `${SHARD_FILE}.db`))).toBe(false);
      // The name is free now, and the shard that is stored again in its file spares it.
      const free = other();
      await free.load();
      await free.persistPending.put(mutation("of the other"));
      await s.applyPatch(upd("org:1", []));
      await s.clear();
      expect((await free.persistPending.load()).map((x) => x.mid)).toEqual(["of the other"]);
      await free.close();
      await s.close();
    });

    it("a new version of the schema that resets the replica", async () => {
      const { make, both } = await device({ first: "shard" });
      const other = defineSchema({ tables: { ...schema.tables, messages: defineTable({ channel: v.number(), body: v.number() }) } });
      const s = await make("m", other);
      expect((s as unknown as { backend: SqliteBackend }).backend.openShard("org:1").queries).toEqual([]);
      await s.close();
      expect(await both()).toEqual(BOTH);
    });
  });

  describe("clear() leaves no text of a shard in the bytes of its files (#1132)", () => {
    const WORDS = ["firstsecret", "latersecret", "oldsecret"];
    /** `old`: the shard was made by a version of the app whose schema had one table more. */
    const device = async (journal: string, o: { then?: string; remove?: (path: string) => void; onExec?: (sql: string) => void } = {}) => {
      const dir = tmp();
      const modes: string[] = [];
      const make = (s: LocalSchema = schema, mode = journal) =>
        sqliteStorage({
          schema: s as typeof schema,
          queries: offlineQueries,
          name: "m",
          open: (n) => {
            const d = createNodeSqliteDriver(join(dir, `${n}.db`));
            const [name, exclusive] = mode.split(" ");
            if (exclusive) d.exec(`PRAGMA locking_mode = EXCLUSIVE`);
            d.exec(`PRAGMA journal_mode = ${name}`);
            if (n !== "m") modes.push(name!.toLowerCase());
            return { exec: (sql, ...p) => (n !== "m" && o.onExec?.(sql), d.exec(sql, ...p)), transaction: (f) => d.transaction(f), close: () => d.close?.() };
          },
          ...(o.remove ? { remove: (n: string) => o.remove!(join(dir, `${n}.db`)) } : {}),
        });
      const more = defineSchema({ tables: { ...schema.tables, left: defineTable({ body: v.string() }).searchIndex("words", { searchField: "body" }) } });
      const before = make(more);
      await before.load();
      (before as unknown as { backend: SqliteBackend }).backend.commit("org:1", { upsert: [{ table: "left", doc: { _id: "left_01HZY3Q8W5ABCDEFGHJKMNPQ01", _creationTime: 1, body: "oldsecret" } }] });
      await before.close();
      let s = make();
      await s.load();
      const srv = engineServer();
      for (let i = 0; i < 40; i++) srv.m("messages:send", { channel: "a", body: `firstsecret ${i} ${"x".repeat(300)}` });
      await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "a" })));
      // Rows that went before `clear()` are in free pages of the file.
      for (let i = 0; i < 40; i++) srv.m("messages:send", { channel: "b", body: `latersecret ${i} ${"x".repeat(300)}` });
      await s.applyPatch(upd("org:1", srv.q("messages:list", { channel: "b" }), 2));
      await s.persistPending.put({ mid: "x", shard: "org:1", fn: "messages:send", args: {}, createdAt: 1, identity: null } as never);
      if (o.then) {
        await s.close();
        s = make(schema, o.then);
        await s.load();
      }
      /** The files of the shard with such a word in their bytes, while the store is open. */
      const told = () => {
        const out: string[] = [];
        for (const f of readdirSync(dir).filter((x) => x !== "m.db" && !x.startsWith("m.db-"))) {
          const bytes = readFileSync(join(dir, f)).toString("latin1");
          for (const w of WORDS) if (bytes.includes(w)) out.push(`${w} in ${f.replace(/^m-\w+/, "")}`);
        }
        return out;
      };
      const mode = () => {
        const { driver } = (s as unknown as { backend: { shard(n: string): { driver: SqlDriver } } }).backend.shard("org:1");
        return [driver.exec("PRAGMA journal_mode").rows[0]!.journal_mode, modes.at(-1)];
      };
      return { s, srv, told, mode, left: () => files(dir).filter((f) => f !== "m.db"), usable: async () => {
        const list = srv.q("messages:list", { channel: "a" });
        await s.applyPatch(upd("org:1", list, 3));
        expect((await s.runQueryLocally(req("org:1")))!.value).toEqual(list);
        const args = { q: "firstsecret" };
        const found = await s.runQueryLocally({ shard: "org:1", fn: "messages:search", args, argsJson: JSON.stringify(args), identity: null });
        expect((found!.value as unknown[]).length).toBeGreaterThan(0);
        expect((await s.persistPending.load()).map((x) => x.mid)).toEqual(["x"]);
        await s.close();
      } };
    };

    it.each(["WAL", "DELETE"])("a mutation waits in it, and the file can go: it goes (%s)", async (journal) => {
      const { s, told, left, usable } = await device(journal, { remove: (p) => ["", ...SQLITE_COMPANIONS].forEach((x) => rmSync(p + x, { force: true })) });
      for (const w of WORDS) expect(told().join()).toContain(w);
      await s.clear();
      expect([told(), left()]).toEqual([[], []]);
      await usable();
    });

    const JOURNALS = ["WAL", "DELETE", "TRUNCATE", "PERSIST", "MEMORY", "DELETE EXCLUSIVE", "PERSIST EXCLUSIVE", "WAL EXCLUSIVE", "PERSIST, then MEMORY", "PERSIST, then WAL", "WAL, then PERSIST"];
    it.each(JOURNALS.flatMap((j) => [[j, "nothing deletes files"], [j, "the file cannot be deleted"]] as const))("the file stays, without them (%s; %s)", async (journals, why) => {
      const [journal, then] = journals.split(", then ");
      let stuck = true;
      const remove = (p: string) => {
        if (stuck) throw new Error("EPERM");
        for (const x of ["", ...SQLITE_COMPANIONS]) rmSync(p + x, { force: true });
      };
      const { s, told, mode, left, usable } = await device(journal!, { ...(then ? { then } : {}), ...(why === "nothing deletes files" ? {} : { remove }) });
      for (const w of WORDS) expect(told().join()).toContain(w);
      await s.clear();
      expect([told(), left()]).toEqual([[], [expect.stringMatching(/^m-/)]]);
      const [now, asked] = mode();
      expect(now).toBe(asked);
      stuck = false;
      // It is in the list of shards still: the next one deletes it, where that works by then.
      await s.clear();
      expect(left()).toHaveLength(why === "nothing deletes files" ? 1 : 0);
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

    it("another connection takes the file while it is rewritten: the journal is in its own mode afterwards", async () => {
      const dir = tmp();
      let other: SqlDriver & { close?(): void } | undefined;
      const s = sqliteStorage({
        schema,
        queries: offlineQueries,
        name: "m",
        open: (n) => {
          const d = createNodeSqliteDriver(join(dir, `${n}.db`));
          d.exec("PRAGMA journal_mode = PERSIST");
          return {
            exec: (sql, ...p) => {
              const r = d.exec(sql, ...p);
              if (n !== "m" && sql === "PRAGMA journal_mode = TRUNCATE") (other = createNodeSqliteDriver(join(dir, `${n}.db`))).exec("BEGIN EXCLUSIVE");
              return r;
            },
            transaction: (f) => d.transaction(f),
            close: () => d.close?.(),
          };
        },
      });
      await s.load();
      await s.applyPatch(upd("org:1", []));
      await s.clear();
      other!.exec("ROLLBACK");
      other!.close?.();
      const { driver } = (s as unknown as { backend: { shard(n: string): { driver: SqlDriver } } }).backend.shard("org:1");
      expect(driver.exec("PRAGMA journal_mode").rows[0]!.journal_mode).toBe("persist");
      await s.close();
    });

    it.each(["WAL", "DELETE", "PERSIST"])("a disk that is full by then: clear() works as it did, and the next one takes the rest (%s)", async (journal) => {
      let full = false;
      const { s, told, usable } = await device(journal, {
        onExec: (sql) => {
          if (full && /^(VACUUM|PRAGMA|INSERT INTO "\w+__\w+")/.test(sql)) throw new Error("database or disk is full");
        },
      });
      full = true;
      await s.clear();
      expect((await s.runQueryLocally(req("org:1")))!.value).toEqual([]);
      expect(told()).not.toEqual([]);
      full = false;
      await s.clear();
      expect(told()).toEqual([]);
      await usable();
    });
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
    /** One whose disk is full: nothing that writes runs, and the checkpoint of a close fails, so that SQLite leaves the WAL. */
    class Disk extends NodeExpoDatabase {
      constructor(private readonly path: string) {
        super(path);
      }
      override prepareSync(sql: string) {
        if (full && !this.path.endsWith("m.db") && !/^SELECT/.test(sql)) throw new Error("database or disk is full");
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
