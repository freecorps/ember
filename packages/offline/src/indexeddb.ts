// IndexedDB offline storage (browsers). One object store per table holds the replicated documents of every shard,
// keyed `[shard, _id]`; each db index (and `by_creation_time`) is an IndexedDB index on `[shard, _k_<index>]`,
// where `_k_<index>` is the server's encoded key (`encodeKey([fields..., _creationTime, _id])`) as an ArrayBuffer.
// IndexedDB compares binary keys bytewise, like SQLite compares the BLOB key column, so every index range the
// query compiler computes is one `IDBKeyRange.bound([shard, lo], [shard, hi], false, true)`.
//
// Queries are synchronous and IndexedDB is not: the reader serves scans it has already fetched and records the
// others as misses; the store fetches them (one transaction) and re-runs the query until nothing is missing.
// Search has no FTS here: `withSearchIndex` loads the table's rows of that shard and runs `jsSearch` (same
// tokenizer and matching, BM25 over the replica).
//
//   import { indexedDbStorage } from "@freecorps/ember-offline/indexeddb";
//   new EmberClient({ url, storage: coordinateTabs({ name: "my-app", open: () => indexedDbStorage({ name: "my-app", schema, queries: { messages } }) }) })
//
// (`coordinateTabs` from "@freecorps/ember-offline": an app that can be open in several tabs needs it, see the README.)

import type { PendingMutationRecord } from "@freecorps/ember-client";
import { dbIndexesOf, indexFields, indexKey, jsSearch, type Doc, type LocalSchema } from "@freecorps/ember-server";
import { bytesToBase64 } from "@freecorps/ember-values";
import { entriesByKey, entryAfter, follows, heldIds, inStep, isBehind, NeedData, type BackendReader, type Commit, type HolderEntry, type OfflineBackend, type PendingOp, type QueryLogEntry, type QueryRecord, type Stamp } from "./backend.ts";
import { createOfflineStorage, type OfflineOptions, type OfflineStore } from "./store.ts";

export interface IndexedDbStorageOptions extends OfflineOptions {
  /** Database name. Default `"ember"`. */
  name?: string;
  /** Default: `globalThis.indexedDB` (inject `fake-indexeddb` in tests). */
  indexedDB?: IDBFactory;
  /** Default: `globalThis.IDBKeyRange`. */
  IDBKeyRange?: typeof IDBKeyRange;
}

const META = "meta";
const PENDING = "pending";
const QUERIES = "queries";
const LOG = "log";
/** The key in `meta` of a shard's entry (`OfflineBackend.holder`). An object: older versions take only strings from there. */
const HOLDER = "holder:";
const tableStore = (table: string) => `t:${table}`;
const keyProp = (index: string) => `_k_${index}`;
const buf = (u: Uint8Array): ArrayBuffer => u.slice().buffer as ArrayBuffer;

const req = <T>(r: IDBRequest<T>): Promise<T> =>
  new Promise((resolve, reject) => {
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
const done = (tx: IDBTransaction): Promise<void> =>
  new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
  });

type StoredRow = { s: string; id: string; doc: Doc } & Record<string, unknown>;

export class IndexedDbBackend implements OfflineBackend {
  private db: IDBDatabase | null = null;
  private readonly factory: IDBFactory;
  private readonly Range: typeof IDBKeyRange;

  constructor(
    private readonly schema: LocalSchema,
    private readonly name = "ember",
    factory?: IDBFactory,
    Range?: typeof IDBKeyRange,
  ) {
    const g = globalThis as { indexedDB?: IDBFactory; IDBKeyRange?: typeof IDBKeyRange };
    const f = factory ?? g.indexedDB;
    const r = Range ?? g.IDBKeyRange;
    if (!f || !r) throw new Error("indexedDbStorage: IndexedDB is not available here");
    this.factory = f;
    this.Range = r;
  }

  /** The stores of the replicated tables. */
  private get tables(): string[] {
    return Object.keys(this.schema.manifest.tables).map(tableStore);
  }

  private get conn(): IDBDatabase {
    if (!this.db) throw new Error("IndexedDbBackend: not open");
    return this.db;
  }

  /** Opens; a different schema version recreates the table stores (the replica is a cache; pending survives). */
  private openDb(version?: number, reset = false): Promise<IDBDatabase> {
    return new Promise((resolve, reject) => {
      const r = version === undefined ? this.factory.open(this.name) : this.factory.open(this.name, version);
      r.onupgradeneeded = (ev) => {
        const db = r.result;
        const tx = r.transaction!;
        if (!db.objectStoreNames.contains(META)) db.createObjectStore(META);
        if (!db.objectStoreNames.contains(PENDING)) db.createObjectStore(PENDING, { autoIncrement: true }).createIndex("mid", "mid", { unique: true });
        if (!db.objectStoreNames.contains(QUERIES)) db.createObjectStore(QUERIES, { keyPath: "key" });
        if (!db.objectStoreNames.contains(LOG)) db.createObjectStore(LOG, { keyPath: ["key", "seq"] });
        if (ev.oldVersion === 0 || reset) {
          for (const n of Array.from(db.objectStoreNames)) if (n.startsWith("t:")) db.deleteObjectStore(n);
          tx.objectStore(QUERIES).clear();
          tx.objectStore(LOG).clear();
          tx.objectStore(META).delete(this.Range.bound(HOLDER, `${HOLDER}\uffff`));
          for (const [table, t] of Object.entries(this.schema.manifest.tables)) {
            const s = db.createObjectStore(tableStore(table), { keyPath: ["s", "id"] });
            for (const i of dbIndexesOf(t)) s.createIndex(i.name, ["s", keyProp(i.name)]);
          }
          tx.objectStore(META).put(this.schema.manifest.version, "schema");
        }
      };
      r.onsuccess = () => {
        const db = r.result;
        db.onversionchange = () => db.close();
        resolve(db);
      };
      r.onerror = () => reject(r.error);
      r.onblocked = () => reject(new Error(`indexedDbStorage: database ${this.name} is open elsewhere with an older version`));
    });
  }

  async open() {
    let db = await this.openDb();
    const stored = await req(db.transaction(META).objectStore(META).get("schema"));
    if (stored !== this.schema.manifest.version || !db.objectStoreNames.contains(LOG)) {
      // A new schema resets the replica; a database from before the log only gains the store.
      const v = db.version + 1;
      db.close();
      db = await this.openDb(v, stored !== this.schema.manifest.version);
    }
    this.db = db;
    const tx = db.transaction([META, QUERIES, LOG]);
    const metaStore = tx.objectStore(META);
    const [keys, values, queries, log] = await Promise.all([
      req(metaStore.getAllKeys()),
      req(metaStore.getAll()),
      req(tx.objectStore(QUERIES).getAll() as IDBRequest<QueryRecord[]>),
      req(tx.objectStore(LOG).getAll() as IDBRequest<QueryLogEntry[]>),
    ]);
    const meta: Record<string, string> = {};
    const holders: Record<string, HolderEntry> = {};
    keys.forEach((k, i) => {
      if (typeof k !== "string" || k === "schema") return;
      if (k.startsWith(HOLDER)) holders[k.slice(HOLDER.length)] = values[i];
      else if (typeof values[i] === "string") meta[k] = values[i];
    });
    return { meta, queries, log, holders };
  }

  async holder(shard: string): Promise<HolderEntry | null> {
    return ((await req(this.conn.transaction(META).objectStore(META).get(HOLDER + shard))) as HolderEntry | undefined) ?? null;
  }

  async openShard(shard: string) {
    const { records, entries } = this.keysOf(shard);
    const tx = this.conn.transaction([META, QUERIES, LOG]);
    const [holder, queries, log] = await Promise.all([
      req(tx.objectStore(META).get(HOLDER + shard) as IDBRequest<HolderEntry | undefined>),
      req(tx.objectStore(QUERIES).getAll(records) as IDBRequest<QueryRecord[]>),
      req(tx.objectStore(LOG).getAll(entries) as IDBRequest<QueryLogEntry[]>),
    ]);
    return { queries, log, holder: holder ?? null };
  }

  async setMeta(key: string, value: string | null) {
    const tx = this.conn.transaction(META, "readwrite");
    if (value === null) tx.objectStore(META).delete(key);
    else tx.objectStore(META).put(value, key);
    await done(tx);
  }

  async loadPending(): Promise<PendingMutationRecord[]> {
    return (await req(this.conn.transaction(PENDING).objectStore(PENDING).getAll())) as PendingMutationRecord[];
  }

  // Follow-up requests are issued from the request callbacks (not after an await) so the transaction stays active.
  async putPending(r: PendingMutationRecord) {
    const tx = this.conn.transaction(PENDING, "readwrite");
    const s = tx.objectStore(PENDING);
    const g = s.index("mid").getKey(r.mid);
    g.onsuccess = () => void (g.result === undefined ? s.add(r) : s.put(r, g.result));
    await done(tx);
  }

  async removePending(mid: string) {
    const tx = this.conn.transaction(PENDING, "readwrite");
    const s = tx.objectStore(PENDING);
    const g = s.index("mid").getKey(mid);
    g.onsuccess = () => void (g.result !== undefined && s.delete(g.result));
    await done(tx);
  }

  async hasPending(mids: readonly string[]): Promise<string[]> {
    const byMid = this.conn.transaction(PENDING).objectStore(PENDING).index("mid");
    const keys = await Promise.all(mids.map((mid) => req(byMid.getKey(mid))));
    return mids.filter((_, i) => keys[i] !== undefined);
  }

  /** A batch of the queue in one readwrite transaction (each lookup issues its write from its callback). */
  async batchPending(ops: ReadonlyArray<PendingOp>) {
    if (!ops.length) return;
    const tx = this.conn.transaction(PENDING, "readwrite");
    const s = tx.objectStore(PENDING);
    const byMid = s.index("mid");
    for (const op of ops) {
      const g = byMid.getKey(op.mid);
      g.onsuccess = () => {
        if (op.record) void (g.result === undefined ? s.add(op.record) : s.put(op.record, g.result));
        else if (g.result !== undefined) s.delete(g.result);
      };
    }
    await done(tx);
  }

  private row(shard: string, table: string, doc: Doc): StoredRow {
    const t = this.schema.manifest.tables[table]!;
    const row: StoredRow = { s: shard, id: doc._id, doc };
    for (const i of dbIndexesOf(t)) {
      // A sparse index without the document: no key property, so the IndexedDB index leaves the record out.
      const key = indexKey(doc, indexFields(t, i.name)!, i.sparse);
      if (key) row[keyProp(i.name)] = buf(key);
    }
    return row;
  }

  async commit(shard: string, c: Commit): Promise<HolderEntry | null | false | void> {
    const tables = c.all || c.prune ? this.tables : new Set([...(c.upsert ?? []), ...(c.delete ?? [])].map((x) => tableStore(x.table)));
    const tx = this.conn.transaction([QUERIES, LOG, ...tables, META], "readwrite");
    let after: HolderEntry | null | false = false;
    let error: unknown;
    const attempt = (f: () => void) => {
      try {
        f();
      } catch (e) {
        // (What a value that cannot be cloned throws: none of it is written.)
        error = e;
        tx.abort();
      }
    };
    const g = tx.objectStore(META).get(HOLDER + shard) as IDBRequest<HolderEntry | undefined>;
    g.onsuccess = () => {
      const entry = g.result ?? null;
      if (!inStep(entry, c)) return;
      attempt(() => {
        this.write(tx, shard, c, isBehind(entry, c) ? attempt : undefined);
        after = entryAfter(entry, c);
        if (after && after !== entry) tx.objectStore(META).put(after, HOLDER + shard);
      });
    };
    await done(tx).catch((e) => {
      throw error ?? e;
    });
    return after;
  }

  /** The writes of a commit, in its transaction. `behind` (what runs a later step of it): `Commit.onto` is looked at. */
  private write(tx: IDBTransaction, shard: string, c: Commit, behind?: (step: () => void) => void): void {
    const q = tx.objectStore(QUERIES);
    const log = tx.objectStore(LOG);
    const entriesOf = (key: string) => this.Range.bound([key], [key, []]);
    if (c.all) {
      const { records, entries, rows } = this.keysOf(shard);
      q.delete(records);
      log.delete(entries);
      for (const t of this.tables) tx.objectStore(t).delete(rows);
    }
    const put = (r: QueryRecord) => {
      q.put(r);
      log.delete(entriesOf(r.key));
    };
    for (const r of c.put ?? []) put(r);
    for (const k of (!c.all && c.drop) || []) {
      q.delete(k);
      log.delete(entriesOf(k));
    }
    for (const [key, entries] of entriesByKey(c)) {
      const onto = behind && c.onto?.get(key);
      const append = () => entries.forEach((e) => log.put(e));
      if (!onto) {
        append();
        continue;
      }
      const look = (now: Stamp | null, seq: number) =>
        behind(() => {
          const what = follows(entries, onto.from, now, seq);
          if (what === "append") append();
          else if (what === "whole") put(onto.whole());
        });
      const last = log.openCursor(entriesOf(key), "prev");
      last.onsuccess = () => {
        const e = last.result?.value as QueryLogEntry | undefined;
        if (e) return look(e, e.seq);
        const r = q.get(key) as IDBRequest<QueryRecord | undefined>;
        r.onsuccess = () => look(r.result ?? null, 0);
      };
    }
    for (const { table, id } of (!c.all && c.delete) || []) tx.objectStore(tableStore(table)).delete([shard, id]);
    for (const { table, doc } of c.upsert ?? []) tx.objectStore(tableStore(table)).put(this.row(shard, table, doc));
    if (c.prune) this.pruneIn(tx, shard);
  }

  async storedShards(): Promise<string[]> {
    const names = [QUERIES, LOG, ...this.tables];
    const tx = this.conn.transaction(names);
    const out = new Set<string>();
    for (const name of names) {
      const c = tx.objectStore(name).openKeyCursor();
      // One key of each shard: the next one comes after all of its keys (as text, or as the first part of an array).
      c.onsuccess = () => {
        if (!c.result) return;
        const key = c.result.key as string | [string, unknown];
        const first = typeof key === "string" ? key : key[0];
        const shard = name === QUERIES || name === LOG ? first.slice(0, first.indexOf("\u0000")) : first;
        out.add(shard);
        c.result.continue(name === QUERIES ? `${shard}\u0001` : name === LOG ? [`${shard}\u0001`] : [shard, []]);
      };
    }
    await done(tx);
    return [...out];
  }

  /** The keys of a shard's records, of their log entries, and of its rows in each table. */
  private keysOf(shard: string) {
    return {
      records: this.Range.bound(`${shard}\u0000`, `${shard}\u0001`, false, true),
      entries: this.Range.bound([`${shard}\u0000`], [`${shard}\u0001`], false, true),
      rows: this.Range.bound([shard], [shard, []]),
    };
  }

  async prune(shard: string) {
    const tx = this.conn.transaction([QUERIES, LOG, ...this.tables], "readwrite");
    this.pruneIn(tx, shard);
    await done(tx);
  }

  private pruneIn(tx: IDBTransaction, shard: string): void {
    const { records, entries, rows } = this.keysOf(shard);
    const rs = tx.objectStore(QUERIES).getAll(records) as IDBRequest<QueryRecord[]>;
    const es = tx.objectStore(LOG).getAll(entries) as IDBRequest<QueryLogEntry[]>;
    // (Asked after the records, so answered after them.)
    es.onsuccess = () => {
      const held = heldIds(rs.result, es.result);
      for (const t of this.tables) {
        const keys = tx.objectStore(t).getAllKeys(rows);
        keys.onsuccess = () => {
          for (const key of keys.result) if (!held.has((key as [string, string])[1])) tx.objectStore(t).delete(key);
        };
      }
    };
  }

  reader(shard: string): BackendReader {
    type Need = { run(tx: IDBTransaction): Promise<unknown>; store: string };
    const cache = new Map<string, unknown>();
    let needs = new Map<string, Need>();
    const lookup = <T>(k: string, store: string, run: (tx: IDBTransaction) => Promise<T>): T => {
      if (cache.has(k)) return cache.get(k) as T;
      if (!needs.has(k)) needs.set(k, { store, run });
      throw new NeedData();
    };
    const hex = (u: Uint8Array) => bytesToBase64(u, true);
    const scanAll = (table: string): Doc[] =>
      lookup(`all\u0000${table}`, tableStore(table), async (tx) => {
        const rows = (await req(tx.objectStore(tableStore(table)).getAll(this.Range.bound([shard], [shard, []])))) as StoredRow[];
        return rows.map((r) => r.doc);
      });
    const reader: BackendReader = {
      get misses() {
        return needs.size;
      },
      scan: (table, index, lo, hi, asc, limit) =>
        lookup(`s\u0000${table}\u0000${index}\u0000${hex(lo)}\u0000${hex(hi)}\u0000${asc}\u0000${limit}`, tableStore(table), (tx) => {
          const range = this.Range.bound([shard, buf(lo)], [shard, buf(hi)], false, true);
          const idx = tx.objectStore(tableStore(table)).index(index);
          const key = keyProp(index);
          const map = (rows: StoredRow[]) => rows.map((r) => ({ key: new Uint8Array(r[key] as ArrayBuffer), doc: r.doc }));
          if (asc) return req(idx.getAll(range, limit)).then((rows) => map(rows as StoredRow[]));
          // Descending in one request where the browser has it (`getAllRecords` with a direction: Chrome 141+), else a
          // cursor, one round trip per row.
          const withRecords = idx as IDBIndex & { getAllRecords?(o: { query?: IDBKeyRange; count?: number; direction?: IDBCursorDirection }): IDBRequest<Array<{ value: unknown }>> };
          if (typeof withRecords.getAllRecords === "function") {
            return req(withRecords.getAllRecords({ query: range, count: limit, direction: "prev" })).then((recs) => map(recs.map((r) => r.value as StoredRow)));
          }
          return new Promise((resolve, reject) => {
            const out: StoredRow[] = [];
            const c = idx.openCursor(range, "prev");
            c.onerror = () => reject(c.error);
            c.onsuccess = () => {
              const cur = c.result;
              if (!cur || out.length >= limit) return resolve(map(out));
              out.push(cur.value as StoredRow);
              cur.continue();
            };
          });
        }),
      get: (table, id) =>
        lookup(`g\u0000${table}\u0000${id}`, tableStore(table), async (tx) => {
          const r = (await req(tx.objectStore(tableStore(table)).get([shard, id]))) as StoredRow | undefined;
          return r?.doc ?? null;
        }),
      pluginQuery: (table, kind, spec, arg) => {
        if (kind.kind !== "search") throw new Error(`index kind ${kind.kind} is not supported in IndexedDB`);
        return jsSearch(scanAll(table), spec, arg as (q: unknown) => unknown);
      },
      fetch: async () => {
        const batch = [...needs];
        needs = new Map();
        if (!batch.length) return;
        const tx = this.conn.transaction([...new Set(batch.map(([, n]) => n.store))]);
        const results = await Promise.all(batch.map(([, n]) => n.run(tx)));
        batch.forEach(([k], i) => cache.set(k, results[i]));
      },
    };
    return reader;
  }

  close() {
    this.db?.close();
    this.db = null;
  }
}

/** Offline storage in IndexedDB (browsers). */
export function indexedDbStorage(options: IndexedDbStorageOptions): OfflineStore {
  return createOfflineStorage(new IndexedDbBackend(options.schema, options.name, options.indexedDB, options.IDBKeyRange), options);
}
