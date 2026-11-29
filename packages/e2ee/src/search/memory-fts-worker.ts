/**
 * The local FTS5 index behind a port (docs/design/e2ee.md §8.2 item 4): by default a dedicated Worker holding an
 * `@sqlite.org/sqlite-wasm` `:memory:` database (zero plaintext on disk: nothing of it is ever written to OPFS or
 * IndexedDB), or the same index in this thread (`inlineFts`: Node, React Native, tests).
 *
 *   // search.worker.ts (a module Worker)
 *   import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
 *   import { serveMemoryFts, sqliteWasmFts } from "@freecorps/ember-e2ee/search/worker";
 *   serveMemoryFts(self, () => sqliteWasmFts(sqlite3InitModule));
 *
 *   // the page
 *   const fts = memoryFtsWorker(new Worker(new URL("./search.worker.ts", import.meta.url), { type: "module" }));
 *
 * Ordering: every call is posted at once, in call order, and the Worker runs them one at a time, to the end (an async
 * step, a checkpoint, finishes before the next message starts). So `apply` and `purge` reach the index in the order
 * they were called: a batch posted before a `lock()`'s purge is written and then purged; one built after it carries
 * the new generation (`purge()` returns it, synchronously) or is dropped by the index's own check. The Worker never
 * sees a key of the E2EE client; it holds plaintext in RAM until the purge.
 */
import { e2eeErrors, fail, isE2eeError, invalidInput, type E2eeErrorCode } from "../errors.ts";
import { MemoryFts, oo1Sql, type FtsApplied, type FtsHit, type FtsIndexSpec, type FtsOp, type FtsSql, type FtsStats, type MemoryFtsOptions, type Oo1Database, type Oo1Module } from "./fts.ts";
import type { EncryptedIndexStore } from "./opfs-encrypted-vfs.ts";

/** The local index as the indexer and the hybrid search use it. */
export interface FtsPort {
  /** The generation batches must carry (`purge()` returns the next one, synchronously). */
  readonly generation: number;
  define(spec: FtsIndexSpec): void;
  apply(name: string, gen: number, ops: readonly FtsOp[]): Promise<FtsApplied>;
  /** Drops every row and watermark (in order with the calls before it); returns the new generation. */
  purge(): number;
  search(name: string, match: string, o?: { filters?: Readonly<Record<string, unknown>>; limit?: number }): Promise<FtsHit[]>;
  stats(name: string): Promise<FtsStats>;
  mark(name: string, id: string): Promise<{ version: number; digest: string | null; deleted: boolean } | null>;
  /**
   * Opt-in persistence (`persistentEncryptedIndex`, >100k documents): loads the encrypted image (if any) with `key`
   * and keeps the key to `checkpoint()` with, until the next purge. Rejects when the port was served without it.
   */
  openPersistence?(key: Uint8Array): Promise<{ restored: boolean }>;
  /** Writes the changed pages of the image, encrypted (nothing when persistence is not open). */
  checkpoint?(): Promise<{ pages: number; written: number; cleanup?: "done" | "failed" } | null>;
  close?(): void;
}

/**
 * The index in this thread, over a synchronous SQLite (`oo1Sql`, `expoSqliteSql`, node:sqlite in tests). `reopen`:
 * a new connection after a purge; with it, every purge also WIPES the connection's memory (`FtsSql.wipe`: sqlite-wasm's
 * whole heap zero-filled, then a fresh module), and calls made meanwhile wait for the new one. Without it (or with a
 * driver that has no `wipe`, expo-sqlite's native SQLite) a purge drops the tables with `secure_delete` and VACUUM,
 * but freed heap blocks of the engine may keep decrypted bytes until they are reused (docs/design/contracts.md).
 */
export function inlineFts(sql: FtsSql, o: MemoryFtsOptions & { persistence?: (key: Uint8Array) => EncryptedIndexStore; reopen?: () => FtsSql | Promise<FtsSql> } = {}): FtsPort & { readonly core: MemoryFts } {
  // A wipe (also one a purge reached inside a batch runs, after its rollback) attaches a new connection.
  const core = new MemoryFts(sql, { ...(o.onWrite ? { onWrite: o.onWrite } : {}), ...(o.reopen ? { onWipe: () => void reattach().catch(() => undefined) } : {}) });
  const names = new Set<string>();
  let store: EncryptedIndexStore | null = null;
  // Persistence steps are async: run in order with each other, and a purge drops the key first.
  let chain: Promise<unknown> = Promise.resolve();
  const serial = <T>(f: () => Promise<T>): Promise<T> => {
    const r = chain.then(f);
    chain = r.catch(() => undefined);
    return r;
  };
  // What index calls wait for: a restore in progress (an `apply` must not commit rows the image then replaces) or a
  // reopen after a wipe. Null when nothing is pending: calls run at once, in this turn, as before.
  let gate: Promise<unknown> | null = null;
  const hold = (p: Promise<unknown>) => {
    const mine = Promise.all([gate, p]).catch(() => undefined);
    gate = mine;
    void mine.then(() => {
      if (gate === mine) gate = null;
    });
  };
  // Still detached once the gate opened (a reopen that failed): opened again now, its failure the call's. A call
  // never runs against a wiped connection, and a failed reopen is retried by the next call.
  const ready = (): Promise<void> | undefined => (core.detached && o.reopen ? reattach() : undefined);
  const run = <T>(f: () => T): Promise<T> => {
    if (gate) return gate.then(ready).then(f);
    const r = ready();
    if (r) return r.then(f);
    try {
      return Promise.resolve(f());
    } catch (e) {
      return Promise.reject(e);
    }
  };
  // One reopen at a time (shared by every call waiting for it).
  let opening: Promise<void> | null = null;
  const reattach = (): Promise<void> => {
    if (!core.detached || !o.reopen) return Promise.resolve();
    if (opening) return opening;
    const open = o.reopen;
    const p = Promise.resolve()
      .then(open)
      .then((next) => {
        if (core.detached) core.attach(next);
      });
    opening = p;
    const done = () => {
      if (opening === p) opening = null;
    };
    p.then(done, done);
    hold(p);
    return p;
  };
  return {
    core,
    get generation() {
      return core.generation;
    },
    define(spec) {
      core.define(spec);
      names.add(spec.name);
    },
    // `gen` is the caller's (captured before any wait): a purge meanwhile drops the batch.
    apply: (name, gen, ops) => run(() => core.apply(name, gen, ops)),
    purge() {
      store?.forget();
      store = null;
      return core.purge();
    },
    search: (name, match, opts) => run(() => core.search(name, match, opts)),
    stats: (name) => run(() => core.stats(name)),
    mark: (name, id) => run(() => core.mark(name, id)),
    close: () => {
      store?.forget();
      store = null;
    },
    ...(o.persistence
      ? {
          openPersistence: (key: Uint8Array) => {
            // The generation of the CALL: a purge before the job even starts (same turn) cancels it too.
            const gen = core.generation;
            const job = serial(async () => {
              if (gen !== core.generation) throw fail("E2eeLocked", { reason: "cancelled" });
              const s = o.persistence!(key);
              let image: Uint8Array | null;
              try {
                image = await s.load();
              } catch (e) {
                // Not kept (nothing to purge it later): the keys it derived go now.
                s.forget();
                throw e;
              }
              // A reopen a purge started (not `gate`: it holds this job): the connection it brings, then the checks.
              if (core.detached && o.reopen && gen === core.generation) {
                try {
                  await reattach();
                } catch (e) {
                  image?.fill(0);
                  s.forget();
                  throw e;
                }
              }
              // A purge while loading: nothing restored, the key dropped.
              if (gen !== core.generation || core.detached) {
                image?.fill(0);
                s.forget();
                throw fail("E2eeLocked", { reason: "cancelled" });
              }
              store?.forget();
              store = s;
              if (!image) return { restored: false };
              try {
                core.importImage(image, [...names]);
              } catch (e) {
                // An image with another index's tables (dropped by `importImage`): not restored, the key dropped.
                store = null;
                s.forget();
                throw e;
              } finally {
                image.fill(0);
              }
              return { restored: true };
            });
            hold(job);
            return job;
          },
          checkpoint: () =>
            serial(async () => {
              const s = store;
              if (!s || core.detached) return null;
              const image = core.exportImage();
              try {
                return await s.save(image);
              } finally {
                image.fill(0);
              }
            }),
        }
      : {}),
  };
}

// ------------------------------------------------------------------------------------------------ over postMessage

/** A Worker, a MessagePort or the Worker's own global (`self`). */
export interface FtsEndpoint {
  postMessage(message: unknown, transfer?: Transferable[]): void;
  addEventListener(type: "message", listener: (e: { data: unknown }) => void): void;
}

type Request =
  | { id: number; op: "define"; spec: FtsIndexSpec }
  | { id: number; op: "apply"; name: string; gen: number; ops: readonly FtsOp[] }
  | { id: number; op: "purge" }
  | { id: number; op: "search"; name: string; match: string; o?: { filters?: Readonly<Record<string, unknown>>; limit?: number } }
  | { id: number; op: "stats"; name: string }
  | { id: number; op: "mark"; name: string; docId: string }
  | { id: number; op: "persist"; key: Uint8Array }
  | { id: number; op: "checkpoint" };
type DistributiveOmit<T, K extends PropertyKey> = T extends unknown ? Omit<T, K> : never;
/** `g`: the index's generation once the request ran (a purge the Worker ran itself, a refused image, a failed COMMIT). */
type Reply = ({ id: number; ok: true; value: unknown } | { id: number; ok: false; code?: string; data?: unknown }) & { g?: number };

/**
 * The Worker side: runs the index over the SQLite `open` gives (`sqliteWasmFts`), one message at a time, in order.
 * `persistence` enables `openPersistence` / `checkpoint` (`persistentEncryptedIndex`).
 */
export function serveMemoryFts(endpoint: FtsEndpoint, open: () => FtsSql | Promise<FtsSql>, o: { persistence?: (key: Uint8Array) => EncryptedIndexStore } = {}): void {
  let port: (FtsPort & { core: MemoryFts }) | null = null;
  let queue: Promise<unknown> = Promise.resolve();
  // `open` again after every purge: the old connection's Wasm heap is zero-filled and the module dropped (`wipe`).
  const get = async () => (port ??= inlineFts(await open(), { reopen: open, ...(o.persistence ? { persistence: o.persistence } : {}) }));
  endpoint.addEventListener("message", (e) => {
    const m = e.data as Request;
    if (typeof m !== "object" || m === null || typeof m.id !== "number") return;
    queue = queue.then(async () => {
      let reply: Reply;
      try {
        const p = await get();
        let value: unknown;
        switch (m.op) {
          case "define":
            value = p.define(m.spec);
            break;
          case "apply":
            value = await p.apply(m.name, m.gen, m.ops);
            break;
          case "purge":
            value = p.purge();
            break;
          case "search":
            value = await p.search(m.name, m.match, m.o);
            break;
          case "stats":
            value = await p.stats(m.name);
            break;
          case "mark":
            value = await p.mark(m.name, m.docId);
            break;
          case "persist":
            if (!p.openPersistence) throw invalidInput("search", "type");
            try {
              value = await p.openPersistence(m.key);
            } finally {
              m.key.fill(0);
            }
            break;
          case "checkpoint":
            value = p.checkpoint ? await p.checkpoint() : null;
            break;
          default:
            throw invalidInput("search", "type");
        }
        reply = { id: m.id, ok: true, value };
      } catch (err) {
        // Only this package's errors cross (fixed messages, closed labels): anything else as a bare failure.
        reply = isE2eeError(err) ? { id: m.id, ok: false, code: err.code, data: err.data } : { id: m.id, ok: false };
      }
      if (port) reply.g = port.generation;
      endpoint.postMessage(reply);
    });
  });
}

/** The page side over a Worker served by `serveMemoryFts` (or a MessagePort). */
export function memoryFtsWorker(endpoint: FtsEndpoint & { terminate?(): void }): FtsPort {
  let next = 1;
  /**
   * The page's generation (what `purge()` returns and batches carry) and the Worker's one it stands for: known (a
   * number), or pending until the reply of the page's last purge says it. A purge the Worker ran on its own (a refused
   * image, a failed COMMIT) is a page generation of its own too, seen in a reply while no page purge is in flight.
   */
  let gen = 0;
  let wg: number | Promise<number> = 0;
  /** The Worker's generation as its last reply said it. */
  let last = 0;
  let purges = 0;
  let settle: ((g: number) => void) | null = null;
  const purgeIds = new Set<number>();
  const waiting = new Map<number, { resolve(v: unknown): void; reject(e: unknown): void }>();
  endpoint.addEventListener("message", (e) => {
    const r = e.data as Reply;
    const w = typeof r === "object" && r !== null ? waiting.get(r.id) : undefined;
    if (!w) return;
    waiting.delete(r.id);
    if (typeof r.g === "number") last = r.g;
    if (purgeIds.delete(r.id)) {
      // The reply of a page purge: the Worker's generation after it (its own purges before it included).
      if (--purges === 0 && settle) {
        settle(last);
        settle = null;
        wg = last;
      }
    } else if (typeof r.g === "number" && purges === 0 && typeof wg === "number" && r.g !== wg) {
      // The Worker purged on its own: what was applied is gone (a new page generation), batches go under its one.
      gen++;
      wg = r.g;
    }
    if (r.ok) w.resolve(r.value);
    else w.reject(rebuild(r.code, r.data));
  });
  const call = <T>(m: DistributiveOmit<Request, "id">, transfer?: Transferable[]): Promise<T> =>
    new Promise<T>((resolve, reject) => {
      const id = next++;
      waiting.set(id, { resolve: resolve as (v: unknown) => void, reject });
      if (transfer) endpoint.postMessage({ ...m, id }, transfer);
      else endpoint.postMessage({ ...m, id });
    });
  return {
    get generation() {
      return gen;
    },
    define: (spec) => void call({ op: "define", spec }).catch(() => {}),
    apply: (name, g, ops) => {
      const dropped = (): FtsApplied => ({ applied: 0, skipped: ops.length, dropped: true });
      // Built under an older page generation (a lock since): dropped, as the index would.
      if (g !== gen) return Promise.resolve(dropped());
      // Posted now with the Worker's generation, or, a page purge in flight, once its reply says it (then checked again).
      if (typeof wg === "number") return call<FtsApplied>({ op: "apply", name, gen: wg, ops });
      return wg.then((w) => (g !== gen ? dropped() : call<FtsApplied>({ op: "apply", name, gen: w, ops })));
    },
    purge() {
      gen++;
      purges++;
      if (!settle) wg = new Promise<number>((r) => (settle = r));
      const id = next;
      purgeIds.add(id);
      void call({ op: "purge" }).catch(() => {});
      return gen;
    },
    search: (name, match, o) => call<FtsHit[]>({ op: "search", name, match, ...(o ? { o } : {}) }),
    stats: (name) => call<FtsStats>({ op: "stats", name }),
    mark: (name, docId) => call({ op: "mark", name, docId }),
    // A copy of the key is TRANSFERRED (its buffer moves to the Worker, which zeroizes it) and zeroed here once posted
    // (a no-op once transferred; an endpoint that only copies leaves no copy behind either). The caller keeps and
    // zeroizes the original.
    openPersistence: (key) => {
      const k = new Uint8Array(key);
      try {
        return call<{ restored: boolean }>({ op: "persist", key: k }, [k.buffer]);
      } finally {
        // Transferred: detached (length 0; `fill` would throw). Copied: zeroed.
        if (k.byteLength) k.fill(0);
      }
    },
    checkpoint: () => call({ op: "checkpoint" }),
    close: () => endpoint.terminate?.(),
  };
}

/** An error the Worker sent back: this package's (its labels checked again by `fail`), else a bare failure. */
function rebuild(code: unknown, data: unknown): unknown {
  if (typeof code === "string" && Object.hasOwn(e2eeErrors, code)) {
    try {
      return fail(code as E2eeErrorCode, data as never);
    } catch {
      // Labels outside the closed lists: refused like any foreign error.
    }
  }
  return invalidInput("search", "format");
}

/**
 * Opens `:memory:` with `@sqlite.org/sqlite-wasm` (`sqliteWasmFts(sqlite3InitModule)`; FTS5 is in the official build),
 * in a module instance of its own (each `init()` is a new one, its own Wasm memory): its `wipe` zero-fills that heap.
 */
export async function sqliteWasmFts(init: () => Promise<{ oo1: { DB: new (name: string, mode: string) => Oo1Database } } & Oo1Module>): Promise<FtsSql> {
  const sqlite3 = await init();
  return oo1Sql(new sqlite3.oo1.DB(":memory:", "c"), sqlite3, { ownsModule: true });
}
