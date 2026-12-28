// In-memory backend: the replica lives as long as the backend object. Useful for tests, SSR and as the reference
// semantics of the other backends (same keys: `docKey` over the index fields, compared bytewise).

import type { PendingMutationRecord } from "@freecorps/ember-client";
import { compareBytes } from "@freecorps/ember-values";
import { indexFields, indexKey, isSparseIndex, jsSearch, type Doc, type LocalSchema } from "@freecorps/ember-server";
import { entriesByKey, entryAfter, follows, heldIds, inStep, isBehind, type BackendReader, type Commit, type HolderEntry, type OfflineBackend, type PendingOp, type QueryLogEntry, type QueryRecord } from "./backend.ts";
import { scanSorted } from "./sorted.ts";
import { createOfflineStorage, type OfflineOptions, type OfflineStore } from "./store.ts";

type Row = { key: Uint8Array; doc: Doc };

export class MemoryBackend implements OfflineBackend {
  readonly meta = new Map<string, string>();
  readonly pending = new Map<string, PendingMutationRecord>();
  readonly queries = new Map<string, QueryRecord>();
  readonly log = new Map<string, QueryLogEntry[]>();
  /** shard → table → id → doc */
  readonly rows = new Map<string, Map<string, Map<string, Doc>>>();
  readonly holders = new Map<string, HolderEntry>();
  /** Sorted rows per `shard\0table\0index`, rebuilt after writes. */
  private sorted = new Map<string, Row[]>();
  schema: LocalSchema | null = null;

  constructor(schema?: LocalSchema) {
    this.schema = schema ?? null;
  }

  /** Schema version the rows were written with: another one resets the replica (pending stays). */
  private version: string | null = null;

  async open() {
    const v = this.schema?.manifest.version ?? null;
    if (this.version !== null && this.version !== v) {
      this.rows.clear();
      this.queries.clear();
      this.log.clear();
      this.holders.clear();
      this.sorted.clear();
    }
    this.version = v;
    return { meta: Object.fromEntries(this.meta), queries: [...this.queries.values()], log: [...this.log.values()].flat(), holders: Object.fromEntries(this.holders) };
  }
  setMeta(key: string, value: string | null) {
    if (value === null) this.meta.delete(key);
    else this.meta.set(key, value);
  }
  loadPending() {
    return [...this.pending.values()];
  }
  putPending(r: PendingMutationRecord) {
    this.pending.set(r.mid, r);
  }
  removePending(mid: string) {
    this.pending.delete(mid);
  }
  batchPending(ops: ReadonlyArray<PendingOp>) {
    for (const op of ops) {
      if (op.record) this.pending.set(op.mid, op.record);
      else this.pending.delete(op.mid);
    }
  }

  private table(shard: string, table: string) {
    let s = this.rows.get(shard);
    if (!s) this.rows.set(shard, (s = new Map()));
    let t = s.get(table);
    if (!t) s.set(table, (t = new Map()));
    return t;
  }

  commit(shard: string, c: Commit): ReturnType<OfflineBackend["commit"]> {
    if (!inStep(this.holder(shard), c)) return false;
    if (c.all) {
      for (const m of [this.queries, this.log]) for (const k of m.keys()) if (k.startsWith(`${shard}\u0000`)) m.delete(k);
      this.rows.delete(shard);
      this.sorted.clear();
    }
    for (const r of c.put ?? []) {
      this.queries.set(r.key, r);
      this.log.delete(r.key);
    }
    for (const k of c.drop ?? []) {
      this.queries.delete(k);
      this.log.delete(k);
    }
    const behind = isBehind(this.holder(shard), c);
    for (const [key, entries] of entriesByKey(c)) {
      const onto = behind ? c.onto?.get(key) : undefined;
      if (onto) {
        const log = this.log.get(key);
        const what = follows(entries, onto.from, log?.at(-1) ?? this.queries.get(key) ?? null, log?.at(-1)?.seq ?? 0);
        if (what === "whole") {
          this.queries.set(key, onto.whole());
          this.log.delete(key);
        }
        if (what !== "append") continue;
      }
      for (const e of entries) this.append(e);
    }
    for (const { table, doc } of c.upsert ?? []) this.table(shard, table).set(doc._id, doc);
    for (const { table, id } of c.delete ?? []) this.table(shard, table).delete(id);
    if (c.upsert?.length || c.delete?.length) this.sorted.clear();
    if (c.prune) this.prune(shard);
    const entry = entryAfter(this.holder(shard), c);
    if (entry) this.holders.set(shard, entry);
    return entry;
  }

  /** Keyed by (key, seq), like the SQLite (INSERT OR REPLACE) and IndexedDB (put) logs. */
  private append(e: QueryLogEntry): void {
    const list = (this.log.get(e.key) ?? []).filter((x) => x.seq !== e.seq);
    list.push(e);
    list.sort((a, b) => a.seq - b.seq);
    this.log.set(e.key, list);
  }

  holder(shard: string) {
    return this.holders.get(shard) ?? null;
  }
  openShard(shard: string) {
    const queries = [...this.queries.values()].filter((r) => r.shard === shard);
    return { queries, log: queries.flatMap((r) => this.log.get(r.key) ?? []), holder: this.holder(shard) };
  }

  storedShards() {
    return [...new Set([...this.rows.keys(), ...[...this.queries.keys(), ...this.log.keys()].map((k) => k.slice(0, k.indexOf("\u0000")))])];
  }
  prune(shard: string) {
    const mine = [...this.queries.values()].filter((r) => r.shard === shard);
    const held = heldIds(mine, mine.flatMap((r) => this.log.get(r.key) ?? []));
    for (const rows of this.rows.get(shard)?.values() ?? []) for (const id of [...rows.keys()]) if (!held.has(id)) rows.delete(id);
    this.sorted.clear();
  }

  reader(shard: string): BackendReader {
    const schema = this.schema;
    if (!schema) throw new Error("MemoryBackend: no schema");
    const sortedRows = (table: string, index: string): Row[] => {
      const k = `${shard}\u0000${table}\u0000${index}`;
      let rows = this.sorted.get(k);
      if (!rows) {
        const tm = schema.manifest.tables[table]!;
        const fields = indexFields(tm, index)!;
        const sparse = isSparseIndex(tm, index);
        // A sparse index leaves out the documents missing one of its fields (no key), as the server's does.
        const keyed: Row[] = [];
        for (const doc of this.table(shard, table).values()) {
          const key = indexKey(doc, fields, sparse);
          if (key) keyed.push({ key, doc });
        }
        rows = keyed.sort((a, b) => compareBytes(a.key, b.key));
        this.sorted.set(k, rows);
      }
      return rows;
    };
    return {
      scan: (table, index, lo, hi, asc, limit) => scanSorted(sortedRows(table, index), lo, hi, asc, limit),
      get: (table, id) => this.table(shard, table).get(id) ?? null,
      pluginQuery: (table, kind, spec, arg) => {
        if (kind.kind !== "search") throw new Error(`index kind ${kind.kind} is not supported offline`);
        return jsSearch([...this.table(shard, table).values()], spec, arg as (q: unknown) => unknown);
      },
    };
  }

  close() {}
}

/**
 * Offline storage in memory: local queries and cached results without persistence (or, with a shared `backend`,
 * surviving a client re-creation in the same process).
 */
export function memoryStorage(options: OfflineOptions & { backend?: MemoryBackend }): OfflineStore {
  const backend = options.backend ?? new MemoryBackend(options.schema);
  backend.schema = options.schema;
  return createOfflineStorage(backend, options);
}
