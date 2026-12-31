// SQLite backend over the server's `SqlDriver` (synchronous): expo-sqlite in apps (expo-sqlite.ts), node:sqlite in
// tests. Each shard's replica is its own database with the server's DDL (typed columns, encoded key columns,
// FTS5 `unicode61 remove_diacritics 2`), written with the server's row codec and read with the server's SQL —
// `withSearchIndex` runs on FTS5 locally. A main database holds metadata, the pending queue and the shard list.
//
//   <name>              _ember_local_meta, _ember_local_pending, _ember_local_shards
//   <name>-<sha(shard)> schema tables + _ember_local_queries + _ember_local_log (records, their row-diff log and
//                       their rows commit atomically)
//
// Shard databases open on demand and at most `maxOpenShards` stay open (least recently used closed first): each
// connection has its own page cache and statements, so an app with many shards does not keep them all. Only drivers
// that can be closed are evicted (a driver without `close` is kept). Readers and commits go through `shard()` on
// every call and run synchronously, so no database is closed while one of them uses it. The first
// open of a shard in a session migrates it (`prepareLocalDatabase`); a reopen after eviction does not.
//
// Cold start: `open()` reads only the main database (metadata, the pending queue, the shard list: what the client's
// `hello` waits for); a shard's records are read when the store first needs that shard (`openShard`). A shard left
// with nothing (no records, rows, log or pending mutation) after a commit that removed some has its database deleted
// (`remove`, when the factory can delete; the file of `opfs-sahpool` goes back to the pool). A file that stays after
// `clear()`, and the main one, are written anew (`writeAnew`), so that no text of what was deleted is in them. New databases use
// `auto_vacuum = INCREMENTAL`, with an `incremental_vacuum` every `VACUUM_EVERY` commits that freed pages. A database
// created before keeps the mode it has (SQLite changes it only with a `VACUUM`): see contracts.md "Offline".

import { decodeJson, encodeJson, type PendingMutationRecord } from "@freecorps/ember-client";
import {
  emptyLocalDatabase,
  jsSearch,
  prepareLocalDatabase,
  sha256Hex,
  sqlLocalReader,
  sqlReplicaWriter,
  type LocalSchema,
  type SqlDriver,
} from "@freecorps/ember-server";
import { entriesByKey, entryAfter, follows, heldIds, inStep, isBehind, type BackendReader, type Commit, type HolderEntry, type OfflineBackend, type PendingOp, type QueryLogEntry, type QueryRecord, type Stamp } from "./backend.ts";
import { createOfflineStorage, type OfflineOptions, type OfflineStore } from "./store.ts";

export type OpenSqlite = (name: string) => SqlDriver & { close?(): void };
/**
 * Deletes a database by name (closed first by the backend), with what SQLite keeps beside it (`SQLITE_COMPANIONS`): after a
 * failure there may be rows in those too. Synchronous: the name may be opened again right after. It throws when something
 * stays, and not when there is nothing to delete.
 */
export type RemoveSqlite = (name: string) => void;

export interface SqliteStorageOptions extends OfflineOptions {
  /** Database name prefix. Default `"ember"`. */
  name?: string;
  /** Opens (creating if needed) a database by name. */
  open: OpenSqlite;
  /** Shard databases kept open at once (least recently used closed first). Default 8. */
  maxOpenShards?: number;
  /**
   * Deletes a database by name: a shard left empty has its database removed, and `clear()` that of one it can neither open nor
   * empty. Without it, both stay (the first written anew by `clear()`, without the text of what was deleted). Not for files
   * that other connections of yours have open: one of them would go on with a file that is no longer there, and with
   * what it held.
   */
  remove?: RemoveSqlite;
}

/** What SQLite adds to the name of a database for the files that it keeps beside it. */
export const SQLITE_COMPANIONS = ["-wal", "-shm", "-journal"] as const;

/** Commits that freed pages before an `incremental_vacuum` (of at most `VACUUM_PAGES` pages). */
export const VACUUM_EVERY = 32;
const VACUUM_PAGES = 256;

const MAIN_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_local_meta" ("k" TEXT PRIMARY KEY, "v" TEXT NOT NULL) STRICT`,
  `CREATE TABLE IF NOT EXISTS "_ember_local_pending" ("seq" INTEGER PRIMARY KEY AUTOINCREMENT, "mid" TEXT NOT NULL UNIQUE, "record" TEXT NOT NULL) STRICT`,
  `CREATE TABLE IF NOT EXISTS "_ember_local_shards" ("shard" TEXT PRIMARY KEY, "db" TEXT NOT NULL) STRICT`,
];
const QUERIES_DDL = [
  `CREATE TABLE IF NOT EXISTS "_ember_local_queries" ("key" TEXT PRIMARY KEY, "record" TEXT NOT NULL) STRICT`,
  `CREATE TABLE IF NOT EXISTS "_ember_local_log" ("key" TEXT NOT NULL, "seq" INTEGER NOT NULL, "entry" TEXT NOT NULL, PRIMARY KEY ("key", "seq")) STRICT`,
  // One row: whose rows the shard holds (`OfflineBackend.holder`).
  `CREATE TABLE IF NOT EXISTS "_ember_local_holder" ("one" INTEGER PRIMARY KEY CHECK ("one" = 1), "tag" TEXT NOT NULL, "n" INTEGER NOT NULL) STRICT`,
];

/**
 * SQLite's `SQLITE_BUSY`, `SQLITE_LOCKED` and `SQLITE_PROTOCOL` (in WAL mode, a race for the locks that another connection
 * kept winning), as the drivers word them.
 */
const LOCKED = /is locked|locking protocol|SQLITE_(BUSY|LOCKED|PROTOCOL)/i;

/** The full-text indexes that are Ember's, by what only its DDL says (server search.ts). One of the app may leave rows out on purpose. */
const OWN_SEARCH = `SELECT "name" FROM sqlite_master WHERE "type" = 'table' AND "sql" LIKE 'CREATE VIRTUAL TABLE%USING fts5(%' AND instr("sql", 'content_rowid=''_rowid''')`;
/**
 * A table of the app whose rowids `VACUUM` would give anew, as it has no INTEGER PRIMARY KEY: whatever points at them (an external-content
 * index, a column with a rowid) would point at other rows.
 */
const RENUMBERED = `SELECT 1 FROM pragma_table_list AS t WHERE t."schema" = 'main' AND t."type" = 'table' AND t."wr" = 0 AND substr(t."name", 1, 7) NOT IN ('_ember_', 'sqlite_')
  AND (SELECT count(*) || max(upper("type")) FROM pragma_table_info(t."name") WHERE "pk" > 0) IS NOT '1INTEGER' LIMIT 1`;

/** (For a cleanup: what fails is left for the next one.) */
const attempt = (f: () => unknown): void => {
  try {
    f();
  } catch {
    /* the rest may still work */
  }
};

type ShardDb = { driver: SqlDriver & { close?(): void }; writer: ReturnType<typeof sqlReplicaWriter>; reader: BackendReader };

export class SqliteBackend implements OfflineBackend {
  private main: (SqlDriver & { close?(): void }) | null = null;
  /** Open shard databases, least recently used first. */
  private readonly shards = new Map<string, ShardDb>();
  private readonly known = new Map<string, string>();
  /** Shards migrated in this session (a reopen after eviction skips it). */
  private readonly prepared = new Set<string>();
  private readonly maxOpen: number;
  private readonly removeDb: RemoveSqlite | undefined;
  /** Database name → commits that freed pages since its last `incremental_vacuum`. */
  private readonly freed = new Map<string, number>();

  constructor(
    private readonly schema: LocalSchema,
    private readonly openDb: OpenSqlite,
    private readonly name = "ember",
    options: { maxOpenShards?: number; remove?: RemoveSqlite } = {},
  ) {
    this.maxOpen = Math.max(1, options.maxOpenShards ?? 8);
    this.removeDb = options.remove;
  }

  private get db() {
    if (!this.main) throw new Error("SqliteBackend: not open");
    return this.main;
  }

  /** The main database only: the shards' records are read on first use (`openShard`). */
  async open() {
    const main = (this.main = this.openDb(this.name));
    incrementalVacuum(main);
    for (const s of MAIN_DDL) main.exec(s);
    const meta: Record<string, string> = {};
    for (const r of main.exec(`SELECT "k", "v" FROM "_ember_local_meta"`).rows) meta[String(r.k)] = String(r.v);
    return { meta, queries: [], log: [], lazy: this.storedShards() };
  }

  /** (Read again: another connection may have added one.) */
  storedShards(): string[] {
    for (const r of this.db.exec(`SELECT "shard", "db" FROM "_ember_local_shards"`).rows) this.known.set(String(r.shard), String(r.db));
    return [...this.known.keys()];
  }

  /** A shard's records and log, opening (and migrating) its database. */
  openShard(shard: string): { queries: QueryRecord[]; log: QueryLogEntry[]; holder: HolderEntry | null } {
    if (!this.isStored(shard)) return { queries: [], log: [], holder: null };
    const { driver } = this.shard(shard);
    return driver.transaction(() => ({ ...this.recordsIn(driver), holder: this.holderIn(driver) }));
  }

  holder(shard: string): HolderEntry | null {
    return this.isStored(shard) ? this.holderIn(this.shard(shard).driver) : null;
  }

  private holderIn(driver: SqlDriver): HolderEntry | null {
    const r = driver.exec(`SELECT "tag", "n" FROM "_ember_local_holder"`).rows[0];
    return r ? { tag: String(r.tag), n: Number(r.n) } : null;
  }

  /** Whether the shard has a database: also one that another connection has made since. */
  private isStored(shard: string): boolean {
    if (!this.known.has(shard)) {
      const r = this.db.exec(`SELECT "db" FROM "_ember_local_shards" WHERE "shard" = ?`, shard).rows[0];
      if (r) this.known.set(shard, String(r.db));
    }
    return this.known.has(shard);
  }

  private recordsIn(driver: SqlDriver): { queries: QueryRecord[]; log: QueryLogEntry[] } {
    return {
      queries: driver.exec(`SELECT "record" FROM "_ember_local_queries"`).rows.map((r) => decodeJson(String(r.record)) as QueryRecord),
      log: driver.exec(`SELECT "entry" FROM "_ember_local_log" ORDER BY "key", "seq"`).rows.map((r) => decodeJson(String(r.entry)) as QueryLogEntry),
    };
  }

  /** A shard's database, opened (and migrated, once per session) on demand, registered in the main database. */
  private shard(shard: string): ShardDb {
    let s = this.shards.get(shard);
    if (s) {
      // Most recently used goes last.
      this.shards.delete(shard);
      this.shards.set(shard, s);
      return s;
    }
    let dbName = this.known.get(shard);
    const list = (db: string) => this.db.exec(`INSERT OR IGNORE INTO "_ember_local_shards" ("shard", "db") VALUES (?, ?)`, shard, db);
    if (dbName) {
      // Another connection may have taken it off the list, with its file. (A read goes on where the list cannot be asked.)
      const db = dbName;
      attempt(() => {
        if (this.db.exec(`SELECT 1 FROM "_ember_local_shards" WHERE "shard" = ?`, shard).rows.length) return;
        this.prepared.delete(shard);
        list(db);
      });
    } else {
      dbName = `${this.name}-${sha256Hex(shard).slice(0, 24)}`;
      list(dbName);
      this.known.set(shard, dbName);
    }
    // Room first: the new connection never makes one more than `maxOpenShards` open, even for a moment.
    this.evict(this.maxOpen - 1);
    const driver = this.openDb(dbName);
    try {
      if (!this.prepared.has(shard)) {
        incrementalVacuum(driver);
        prepareLocalDatabase(driver, this.schema);
        for (const ddl of QUERIES_DDL) driver.exec(ddl);
        this.prepared.add(shard);
      }
      s = { driver, writer: sqlReplicaWriter(driver, this.schema), reader: sqlLocalReader(driver, this.schema) };
    } catch (e) {
      driver.close?.();
      throw e;
    }
    this.shards.set(shard, s);
    return s;
  }

  /**
   * Closes the least recently used shard databases until at most `limit` stay open. A driver without `close` (the
   * factory may hand out one shared connection) is kept and reused, never dropped unclosed — reopening it would leak
   * a connection on every switch; one whose `close` throws stays open (and in use) too.
   */
  private evict(limit: number): void {
    let over = this.shards.size - limit;
    for (const [k, open] of [...this.shards]) {
      if (over <= 0) break;
      if (!open.driver.close) continue;
      try {
        open.driver.close();
      } catch {
        continue;
      }
      this.shards.delete(k);
      over--;
    }
  }

  setMeta(key: string, value: string | null) {
    if (value === null) this.db.exec(`DELETE FROM "_ember_local_meta" WHERE "k" = ?`, key);
    else this.db.exec(`INSERT INTO "_ember_local_meta" ("k", "v") VALUES (?, ?) ON CONFLICT ("k") DO UPDATE SET "v" = excluded."v"`, key, value);
  }

  loadPending(): PendingMutationRecord[] {
    return this.db.exec(`SELECT "record" FROM "_ember_local_pending" ORDER BY "seq"`).rows.map((r) => decodeJson(String(r.record)) as PendingMutationRecord);
  }
  putPending(r: PendingMutationRecord) {
    this.db.exec(
      `INSERT INTO "_ember_local_pending" ("mid", "record") VALUES (?, ?) ON CONFLICT ("mid") DO UPDATE SET "record" = excluded."record"`,
      r.mid,
      encodeJson(r),
    );
  }
  removePending(mid: string) {
    this.db.exec(`DELETE FROM "_ember_local_pending" WHERE "mid" = ?`, mid);
    this.vacuumSoon(this.name, this.db);
  }
  /** (Tabs share it through the one that opened it: `tabs.ts`.) */
  hasPending(mids: readonly string[]): string[] {
    const there = new Set(this.db.exec(`SELECT "mid" FROM "_ember_local_pending"`).rows.map((r) => r.mid));
    return mids.filter((mid) => there.has(mid));
  }
  batchPending(ops: ReadonlyArray<PendingOp>) {
    this.db.transaction(() => {
      for (const op of ops) {
        if (op.record) this.putPending(op.record);
        else this.db.exec(`DELETE FROM "_ember_local_pending" WHERE "mid" = ?`, op.mid);
      }
    });
    if (ops.some((o) => !o.record)) this.vacuumSoon(this.name, this.db);
  }

  /** One more commit that freed pages in `name`: every `VACUUM_EVERY` of them, a bounded `incremental_vacuum`. */
  private vacuumSoon(name: string, driver: SqlDriver): void {
    const n = (this.freed.get(name) ?? 0) + 1;
    if (n < VACUUM_EVERY) {
      this.freed.set(name, n);
      return;
    }
    this.freed.set(name, 0);
    try {
      // A no-op where auto_vacuum is not incremental (a database created before it).
      driver.exec(`PRAGMA incremental_vacuum(${VACUUM_PAGES})`);
    } catch {
      /* not supported here: the file keeps its free pages */
    }
  }

  /**
   * After a commit that removed something: a shard left with nothing (no records, log, rows, nor a pending mutation
   * for it) has its database closed, unregistered and deleted (with `remove`; a driver that cannot be closed stays).
   * Returns whether it went. Never throws: the commit before it is durable, and a cleanup that fails leaves the shard
   * registered (reopened by its next use). `"left"`: its file could not be deleted.
   */
  private removeIfEmpty(shard: string, s: ShardDb): boolean | "left" {
    const d = s.driver;
    const close = d.close?.bind(d);
    const dbName = this.known.get(shard);
    if (!this.removeDb || !close || !dbName) return false;
    try {
      const hasRow = (sql: string) => d.exec(sql).rows.length > 0;
      if (hasRow(`SELECT 1 FROM "_ember_local_queries" LIMIT 1`) || hasRow(`SELECT 1 FROM "_ember_local_log" LIMIT 1`)) return false;
      for (const t of Object.keys(this.schema.manifest.tables)) if (hasRow(`SELECT 1 FROM "${t.replace(/"/g, '""')}" LIMIT 1`)) return false;
      for (const r of this.db.exec(`SELECT "record" FROM "_ember_local_pending"`).rows) {
        if ((decodeJson(String(r.record)) as { shard?: unknown }).shard === shard) return false;
      }
    } catch {
      return false;
    }
    try {
      close();
    } catch {
      return false;
    }
    // Closed: whatever comes next, the next use opens it again.
    this.shards.delete(shard);
    this.prepared.delete(shard);
    this.freed.delete(dbName);
    // The file first: while it may be there, the shard stays on the list, for the next `clear()` (#1169).
    try {
      this.removeDb(dbName);
    } catch {
      return "left";
    }
    // (Not both in a transaction: a driver whose commit fails and leaves it open would lose the mutations stored after it.)
    try {
      this.db.exec(`DELETE FROM "_ember_local_shards" WHERE "shard" = ?`, shard);
      this.known.delete(shard);
    } catch {
      // On the list without a file: its next use makes a new one under the same name.
    }
    return true;
  }

  /**
   * After `clear()`, where the file of a shard stays: SQLite overwrites nothing that it deletes, so the text of the rows is in the bytes of the
   * file still. The full-text indexes are made anew (a deleted row leaves its words in them), then `VACUUM` writes the database without its free
   * pages, and the checkpoint cuts the WAL to nothing. No `VACUUM` where the app has a table that it would harm (`RENUMBERED`). It costs by what is left: 10 ms after 40,000 rows where that is
   * nothing, but the tables that the app itself has in the same file are written again by each `clear()`. (`secure_delete` instead makes the commit itself write more, so that `clear()` fails on a disk with less room, and leaves those words.)
   * A rollback journal gets the old pages, and `PERSIST`, or a connection with `locking_mode = EXCLUSIVE`, leaves them in it, as does a connection in
   * `MEMORY` mode with the journal of one before it: so all of it is done in `TRUNCATE` mode, and then the mode is as it was.
   * It deletes no file and takes no shard off the list. Never throws: the rows are gone from every query, and what fails now (a full disk, the file
   * open elsewhere) the next `clear()` does.
   */
  private scrub(shard: string): void {
    attempt(() => this.writeAnew(this.shard(shard).driver));
  }

  /** The main database too: the text of the mutations that were sent, and of what else was in it, goes; those that wait stay as they are. */
  cleared(): void {
    attempt(() => this.writeAnew(this.db));
  }

  private writeAnew(driver: SqlDriver): void {
    // (Another connection has the file: each statement more would wait for it as long as the driver does.)
    let taken = false;
    const run = (sql: string): void => {
      if (taken) return;
      try {
        driver.exec(sql);
      } catch (e) {
        taken = LOCKED.test(String((e as Error)?.message ?? e));
      }
    };
    attempt(() => {
      const mode = String(driver.exec("PRAGMA journal_mode").rows[0]?.journal_mode ?? "wal");
      const rollback = /^\w+$/.test(mode) && mode !== "wal";
      try {
        if (rollback) run("PRAGMA journal_mode = TRUNCATE");
        for (const { name } of driver.exec(OWN_SEARCH).rows) {
          const table = `"${String(name).replace(/"/g, '""')}"`;
          run(`INSERT INTO ${table} (${table}) VALUES ('rebuild')`);
        }
        if (!driver.exec(RENUMBERED).rows.length) run("VACUUM");
        // (For where there was no `VACUUM`, or it failed: it frees what it can without a copy.)
        run("PRAGMA incremental_vacuum");
        run("PRAGMA wal_checkpoint(TRUNCATE)");
      } finally {
        if (rollback) attempt(() => driver.exec(`PRAGMA journal_mode = ${mode}`));
      }
    });
  }

  /**
   * Deletes the database of a shard that cannot be opened or emptied, whatever is in it (with `remove`; #1012). Only for
   * `clear()`: a read that fails may do so in passing, and must not cost the stored values. For the same reason not when
   * `why` says that another connection has it: that one would go on with a file that is no longer there.
   */
  discard(shard: string, why: unknown): boolean {
    const dbName = this.known.get(shard);
    if (!this.removeDb || !dbName || LOCKED.test(String((why as Error)?.message ?? why))) return false;
    const s = this.shards.get(shard);
    if (s) {
      if (!s.driver.close) return false;
      s.driver.close();
      this.shards.delete(shard);
    }
    this.prepared.delete(shard);
    // The file first: while it may be there, the shard stays registered, for the next `clear()`.
    this.removeDb(dbName);
    this.freed.delete(dbName);
    this.db.exec(`DELETE FROM "_ember_local_shards" WHERE "shard" = ?`, shard);
    this.known.delete(shard);
    return true;
  }

  commit(shard: string, c: Commit): ReturnType<OfflineBackend["commit"]> {
    const s = this.shard(shard);
    const after = s.driver.transaction(() => {
      // (The lock for writing first: in WAL mode a commit of another connection after the read would fail the write.)
      s.driver.exec(`UPDATE "_ember_local_holder" SET "n" = "n" WHERE 0`);
      const entry = this.holderIn(s.driver);
      if (!inStep(entry, c)) return false;
      if (c.all) {
        for (const t of ["_ember_local_queries", "_ember_local_log"]) s.driver.exec(`DELETE FROM "${t}"`);
        emptyLocalDatabase(s.driver, this.schema);
      }
      const put = (r: QueryRecord) => {
        s.driver.exec(
          `INSERT INTO "_ember_local_queries" ("key", "record") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "record" = excluded."record"`,
          r.key,
          encodeJson(r),
        );
        s.driver.exec(`DELETE FROM "_ember_local_log" WHERE "key" = ?`, r.key);
      };
      for (const r of c.put ?? []) put(r);
      for (const k of (!c.all && c.drop) || []) {
        s.driver.exec(`DELETE FROM "_ember_local_queries" WHERE "key" = ?`, k);
        s.driver.exec(`DELETE FROM "_ember_local_log" WHERE "key" = ?`, k);
      }
      const behind = isBehind(entry, c);
      for (const [key, entries] of entriesByKey(c)) {
        const onto = behind ? c.onto?.get(key) : undefined;
        if (onto) {
          const last = s.driver.exec(`SELECT "seq", "entry" FROM "_ember_local_log" WHERE "key" = ? ORDER BY "seq" DESC LIMIT 1`, key).rows[0];
          const now = last?.entry ?? s.driver.exec(`SELECT "record" FROM "_ember_local_queries" WHERE "key" = ?`, key).rows[0]?.record;
          const what = follows(entries, onto.from, now === undefined ? null : (decodeJson(String(now)) as Stamp), Number(last?.seq ?? 0));
          if (what === "whole") put(onto.whole());
          if (what !== "append") continue;
        }
        for (const e of entries) s.driver.exec(`INSERT OR REPLACE INTO "_ember_local_log" ("key", "seq", "entry") VALUES (?, ?, ?)`, key, e.seq, encodeJson(e));
      }
      for (const { table, id } of (!c.all && c.delete) || []) s.writer.delete(table, id);
      for (const { table, doc } of c.upsert ?? []) s.writer.upsert(table, doc);
      if (c.prune) this.pruneIn(s);
      const next = entryAfter(entry, c);
      if (next && next !== entry) s.driver.exec(`INSERT OR REPLACE INTO "_ember_local_holder" ("one", "tag", "n") VALUES (1, ?, ?)`, next.tag, next.n);
      return next;
    });
    if (after === false) return false;
    if (c.all || c.prune || c.drop?.length || c.delete?.length) {
      const nothing = !c.put?.length && !c.upsert?.length;
      const went = nothing && this.removeIfEmpty(shard, s);
      if (went === true) return null;
      if (went && !c.all) return after;
      if (nothing && c.all) this.scrub(shard);
      else this.vacuumSoon(this.known.get(shard) ?? shard, s.driver);
    }
    return after;
  }

  prune(shard: string) {
    if (!this.known.has(shard)) return;
    const s = this.shard(shard);
    const gone = s.driver.transaction(() => this.pruneIn(s));
    if (gone && !this.removeIfEmpty(shard, s)) this.vacuumSoon(this.known.get(shard) ?? shard, s.driver);
  }

  private pruneIn(s: ShardDb): boolean {
    const { queries, log } = this.recordsIn(s.driver);
    return this.deleteRows(s, heldIds(queries, log));
  }

  /** Every row but those in `held`. Whether there was one. */
  private deleteRows(s: ShardDb, held: ReadonlySet<string>): boolean {
    let gone = false;
    for (const t of Object.keys(this.schema.manifest.tables)) {
      for (const r of s.driver.exec(`SELECT "_id" FROM "${t.replace(/"/g, '""')}"`).rows) {
        if (held.has(String(r._id))) continue;
        s.writer.delete(t, String(r._id));
        gone = true;
      }
    }
    return gone;
  }

  reader(shard: string): BackendReader {
    // A shard never written has no replica: read as empty without creating a database for it.
    if (!this.known.has(shard)) {
      return { scan: () => [], get: () => null, pluginQuery: (_t, _k, spec, arg) => jsSearch([], spec, arg as (q: unknown) => unknown) };
    }
    // Through `shard()` on every call: a database closed by the LRU meanwhile is opened again.
    return {
      scan: (...a) => this.shard(shard).reader.scan(...a),
      get: (...a) => this.shard(shard).reader.get(...a),
      pluginQuery: (...a) => this.shard(shard).reader.pluginQuery!(...a),
    };
  }

  close() {
    for (const s of this.shards.values()) s.driver.close?.();
    this.shards.clear();
    this.prepared.clear();
    this.main?.close?.();
    this.main = null;
  }
}

/**
 * `auto_vacuum = INCREMENTAL` for a database without tables yet (a new one): freed pages can then be returned to the
 * file system a few at a time (`incremental_vacuum`). On an existing database it changes nothing (only `VACUUM` does).
 */
function incrementalVacuum(driver: SqlDriver): void {
  try {
    driver.exec(`PRAGMA auto_vacuum = INCREMENTAL`);
  } catch {
    /* not supported by this driver: the default */
  }
}

/** Offline storage on SQLite through any synchronous driver factory (`SqlDriver`). */
export function sqliteStorage(options: SqliteStorageOptions): OfflineStore {
  return createOfflineStorage(new SqliteBackend(options.schema, options.open, options.name, options), options);
}
