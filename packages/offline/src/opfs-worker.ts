// The Worker half of OPFS storage: SQLite-Wasm (`@sqlite.org/sqlite-wasm`, optional peer) on the Origin Private
// File System through the `opfs-sahpool` VFS. Sync access handles exist only in dedicated Workers, and the SQL path
// is synchronous (`SqlDriver`), so the whole offline store runs here — the server's DDL, row codec, SQL compiler and
// FTS5 search, exactly as `sqliteStorage` — and the page talks to it with `opfsStorage` (opfs.ts) over postMessage.
// `opfs-sahpool` needs no COOP/COEP headers (no SharedArrayBuffer).
//
// Tabs: the pool's files can be held by one Worker at a time, so the Workers of every tab elect a leader with Web
// Locks (tabs.ts); only the leader installs the VFS and opens the databases, the others forward over a
// BroadcastChannel. When the leader goes away, the next Worker installs the VFS (retrying while the old handles
// are released) and takes over.
//
//   // ember-offline.worker.ts — bundled as a module worker; imports the same schema and query() definitions
//   import { serveOpfsStorage } from "@freecorps/ember-offline/opfs-worker";
//   import schema from "../ember/schema";
//   import { list, search } from "../ember/messages";
//   serveOpfsStorage({ name: "chat", schema, queries: { "messages:list": list, "messages:search": search },
//                      sync: [{ query: "messages:recent", args: { days: 90 } }] });

import { serveStorage, type Endpoint, type Served } from "./remote.ts";
import { sqliteWasmStorage, type WasmSqliteDatabase } from "./sqlite-wasm.ts";
import { SQLITE_COMPANIONS } from "./sqlite.ts";
import type { OfflineOptions, OfflineStore } from "./store.ts";
import { coordinateTabs, type LockManagerLike, type TabCoordinator, type TabRole } from "./tabs.ts";

/** The part of the SQLite-Wasm module (`await sqlite3InitModule()`) used here. */
export interface Sqlite3Module {
  installOpfsSAHPoolVfs(opts: { name?: string; directory?: string; initialCapacity?: number; clearOnInit?: boolean }): Promise<SahPool>;
}

/** The part of the `opfs-sahpool` pool utility used here. */
export interface SahPool {
  OpfsSAHPoolDb: new (filename: string) => WasmSqliteDatabase;
  reserveMinimumCapacity(n: number): Promise<number>;
  /** Files the pool can hold / holds now (every database stored, open or not, and live journals). */
  getCapacity?(): number;
  getFileCount?(): number;
  /** Deletes a (closed) database file of the pool (its slot goes back to the pool). */
  unlink?(filename: string): boolean;
  pauseVfs(): unknown;
  unpauseVfs(): Promise<unknown>;
  isPaused(): boolean;
}

export interface OpfsWorkerOptions extends OfflineOptions {
  /**
   * Storage name (OPFS directory `.ember-<name>`, database prefix, tab lock / channel). Default `"ember"`. It throws for one that
   * would put all databases in one file: with `#` or `?`, or with a slash at its start and none after it (`/chat`);
   * and for one that the browser cannot read as part of a URL, under which no database opens (`/a<b/c`).
   */
  name?: string;
  /** Loads SQLite-Wasm. Default: `import("@sqlite.org/sqlite-wasm")` and its default init. */
  sqlite3?: () => Promise<Sqlite3Module>;
  /**
   * Files the pool starts with (default 16). Every database the pool stores takes one, open or closed — the main
   * database plus one per shard — and a transaction's journal one more while it runs. The pool grows by itself to
   * keep `OPFS_CAPACITY_HEADROOM` free files beyond what it holds (on open, and after each new shard database), so
   * this is only the floor.
   */
  capacity?: number;
  /** Coordinate the tabs that open this storage (default true; needs Web Locks). */
  multiTab?: boolean;
  /** Tests: the lock manager / channel (default `navigator.locks`, `BroadcastChannel`). */
  locks?: LockManagerLike | null;
  channel?: Endpoint & { close(): void };
  /** Where the page is (default: the worker global scope). */
  scope?: Endpoint;
  /** This Worker became the leader (owns the files) / a follower / closed. */
  onRoleChange?(role: TabRole): void;
}

/**
 * Free files the pool keeps beyond those it holds: room for new shard databases (and their journals) created before
 * the background growth lands. `opfs-sahpool` cannot add files synchronously, and a database is opened (created)
 * synchronously, so the pool grows ahead of need instead: a full pool fails the open (`SAH pool is full`).
 */
export const OPFS_CAPACITY_HEADROOM = 8;

// Only apps that import this module (OPFS users) make their bundler resolve the optional peer.
const defaultSqlite3 = async (): Promise<Sqlite3Module> => {
  const m = (await import("@sqlite.org/sqlite-wasm")) as unknown as { default: () => Promise<Sqlite3Module> };
  return await m.default();
};

/**
 * The name under which the pool keeps a file: it encodes the one that a database is opened with (a space, an accent), and
 * `unlink` answers `false` for one that is not encoded, as for any that it does not have.
 */
const pooled = (file: string): string => new URL(file, "file://localhost/").pathname;

/**
 * The name of the storage, unless it is one that cannot work. The pool parses `/<name>.db` as a URL, which ends a path at `#` and `?`, and
 * takes what is between a slash at the start of the name (`/` or `\`) and the next one for a host, and leaves it out: `/chat` leaves no path at all.
 * Then the main database and those of the shards are one file. Any other name gives each database a file of its own (`test/opfs.test.ts`
 * tries every character), and is not refused, however odd the file is called: there may be a storage of that name.
 */
function storageName(options: OpfsWorkerOptions): string {
  const name = options.name ?? "ember";
  let same = true;
  try {
    same = pooled(`/${name}.db`) === pooled(`/${name}-0.db`);
  } catch {
    /* no URL at all (`/a<b/c`: no host is called so), so that the pool opens nothing either */
  }
  if (same) throw new Error(`offline store: ${JSON.stringify(name)} cannot be the name of an OPFS storage, as its databases would not get a file each: do not use "#" or "?" in it, nor start it with "/" or "\\"`);
  return name;
}

/** Opens OPFS storage in this Worker (the leader's job). Call `close()` to release the files (pauses the VFS). */
export async function openOpfsStore(options: OpfsWorkerOptions, loaded?: { pool?: SahPool }): Promise<OfflineStore> {
  const name = storageName(options);
  let pool = loaded?.pool;
  if (!pool) {
    const sqlite3 = await (options.sqlite3 ?? defaultSqlite3)();
    pool = await sqlite3.installOpfsSAHPoolVfs({ name: `ember-${name}`, directory: `.ember-${name}`, initialCapacity: options.capacity ?? 16 });
    if (loaded) loaded.pool = pool;
  } else if (pool.isPaused()) await pool.unpauseVfs();
  const p = pool;
  /** Files needed now: those stored plus the headroom (the configured capacity at least). */
  const wanted = () => Math.max(options.capacity ?? 16, (p.getFileCount?.() ?? 0) + OPFS_CAPACITY_HEADROOM);
  try {
    // Every shard database already stored counts: a store with many shards reopens with room for new ones.
    await p.reserveMinimumCapacity(wanted());
  } catch (e) {
    // Do not keep the files while failing: another tab's Worker (or our next attempt) must be able to take them.
    if (!p.isPaused()) p.pauseVfs();
    throw e;
  }
  let growing: Promise<unknown> | null = null;
  /** A database opened while a growth was under way: looked at again once it settles (it was sized before those). */
  let again = false;
  /** After a database opens (maybe a new file): tops the free files back up to the headroom, in the background. */
  const grow = (): void => {
    if (!p.getCapacity || !p.getFileCount) return;
    if (growing) {
      again = true;
      return;
    }
    if (p.getCapacity() - p.getFileCount() >= OPFS_CAPACITY_HEADROOM / 2) return;
    growing = p
      .reserveMinimumCapacity(wanted())
      .catch(() => undefined) // retried after the next open; a full pool fails that open, not this
      .finally(() => {
        growing = null;
        if (again) {
          again = false;
          grow();
        }
      });
  };
  const store = sqliteWasmStorage({
    ...options,
    name,
    open: (n) => {
      const db = new p.OpfsSAHPoolDb(`/${n}.db`);
      grow();
      return db;
    },
    // A shard left empty gives its file back to the pool.
    ...(p.unlink ? { remove: (n: string) => ["", ...SQLITE_COMPANIONS].forEach((x) => p.unlink!(pooled(`/${n}.db${x}`))) } : {}),
  });
  const close = store.close.bind(store);
  store.close = async () => {
    await close();
    // After the flush: growth its writes started (and any follow-up) is done before the handles are released.
    while (growing) await growing;
    // Release the access handles so another tab's Worker can take over.
    if (!p.isPaused()) p.pauseVfs();
  };
  return store;
}

/** Serves OPFS storage to the page (`opfsStorage`), coordinating with the other tabs' Workers. */
export function serveOpfsStorage(options: OpfsWorkerOptions): { storage: TabCoordinator; served: Served } {
  // Here already: the Worker fails with it, and so does the page's `load()`, at once.
  const name = storageName(options);
  const loaded: { pool?: SahPool } = {};
  const storage = coordinateTabs({
    name: `opfs:${name}`,
    open: () => openOpfsStore(options, loaded),
    ...(options.multiTab === false ? { locks: null } : options.locks !== undefined ? { locks: options.locks } : {}),
    ...(options.channel ? { channel: options.channel } : {}),
    ...(options.onRoleChange ? { onRoleChange: options.onRoleChange } : {}),
  });
  const scope = options.scope ?? (globalThis as unknown as Endpoint);
  const served = serveStorage(storage, scope);
  return { storage, served };
}
