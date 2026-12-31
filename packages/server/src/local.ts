// Offline / local query execution (PLAN §10 "Full offline"). An offline client keeps a replica of the rows its
// queries returned (same documents, same encoded index keys) and runs *explicitly registered* queries against it
// with the same `QueryImpl` as the engine: same index ranges, filters, order, pagination cursors and read sets.
//
// - `runLocalQuery` runs one query handler over a `LocalReader` (sync). The reader is the storage seam:
//   `sqlLocalReader` (local SQLite: expo-sqlite, node:sqlite in tests) uses the server's SQL; the IndexedDB
//   adapter (in @freecorps/ember-offline) answers the same `scan(index, [lo, hi))` with an IDBKeyRange.
// - Only pure database reads run locally: `ctx.db.get/query/normalizeId` and plugin index queries the reader
//   supports (FTS5 search on SQLite, `jsSearch` elsewhere). `ctx.db.aggregate`, `ctx.db.sql`, `ctx.storage` and `ctx.runQuery`
//   throw `OfflineUnsupported` (the replica has no aggregates, no `_files`, and a partial row set).
// - `prepareLocalDatabase` / `sqlReplicaWriter` give a local SQLite the server's DDL (tables, key columns, FTS5
//   with `unicode61 remove_diacritics 2`) and write replicated documents with the server's row codec.

import {
  compareValues,
  inKeyRange,
  isPlainObject,
  validate,
  type Shape, withDefaults } from "@freecorps/ember-values";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { CLASSIC_STORAGE, docKey, indexFields, indexKey, readSetFields, readSetSparse, storedKeyOf, storedKeys, type StoredKey } from "./ddl.ts";
import { passes } from "./filter.ts";
import { EmberError } from "./errors.ts";
import { answerOf, handOver } from "./hand-over.ts";
import { authApi, failApi, flattenFunctions, isRegisteredFunction, type AnyRegisteredFunction } from "./functions.ts";
import { anyForeign, foreignTableOf, isForeignId, type ForeignIds } from "./foreignIds.ts";
import { idPrefix } from "./ids.ts";
import { idOfTable, isTableFirst } from "./table-first.ts";
import type { IndexKind } from "./indexKinds.ts";
import { decodeRow, encodeFields, fieldOf, tableLayout } from "./layout.ts";
import { applyMigration, backfillStep, planMigration, storedVersion, tablesEverIn } from "./migrate.ts";
import { QueryImpl, sqlPluginQuery, sqlScan, type QueryEnv, type ScannedRow, type TableRuntime } from "./query.ts";
import type { SchemaManifest } from "./schema.ts";
import { writeShapeOf } from "./variants.ts";
import { searchIndexKind, tokenize } from "./search.ts";
import { aggregateKind, aggregatesOf, aggregateTable } from "./aggregate.ts";
import { vectorIndexKind } from "./vector.ts";
import { aiSearchIndexKind } from "./aiSearch.ts";
import { isExternalKind } from "./external.ts";
import type { Doc, Identity, IndexSpec, ReadSet, RowChange } from "./types.ts";
import { DEFAULT_LIMITS } from "./limits.ts";
import { syncRun } from "./sync-value.ts";

/** What local execution needs from a schema (a `SchemaDefinition` satisfies it). */
export type LocalSchema = { manifest: SchemaManifest; indexKinds: ReadonlyMap<string, IndexKind> };

/**
 * A `LocalSchema` from a manifest JSON (`ember/_generated/manifest.json` → `.schema`), for clients that do not
 * import `ember/schema.ts`. Search and aggregates are built in; pass other index-kind plugins the schema uses.
 */
export function localSchema(manifest: SchemaManifest, indexKinds: IndexKind[] = []): LocalSchema {
  const kinds = new Map<string, IndexKind>();
  for (const k of [searchIndexKind as IndexKind, aggregateKind as IndexKind, vectorIndexKind as IndexKind, aiSearchIndexKind as IndexKind, ...indexKinds]) kinds.set(k.kind, k);
  return { manifest, indexKinds: kinds };
}

/**
 * Synchronous reads of one shard's replica. An async store (IndexedDB) serves reads from what it has fetched and
 * throws (or records a miss) for the rest; its caller fetches and re-runs the query (see @freecorps/ember-offline).
 */
export interface LocalReader {
  /** Rows of db index `index` with key in `[lo, hi)`, in key order (descending when `!asc`), at most `limit`. */
  scan(table: string, index: string, lo: Uint8Array, hi: Uint8Array, asc: boolean, limit: number): ScannedRow[];
  get(table: string, id: string): Doc | null;
  /** Plugin index queries (search). Omitted → `OfflineUnsupported`. */
  pluginQuery?(table: string, kind: IndexKind, spec: IndexSpec, arg: unknown): { docs: Doc[]; data?: unknown };
}

export type LocalQueryOptions = {
  schema: LocalSchema;
  reader: LocalReader;
  /** Who the query runs as (decoded from the last known token; not verified: the data is local anyway). */
  identity?: Identity | null;
  now?: number;
  /** Documents read per run (default: the function's `limits.documentsRead`, else 16 384, like the server). */
  rowsRead?: number;
  /** The shard's table-number map of imported foreign ids (`localIds`); without it they resolve through the replica. */
  foreignIds?: ForeignIds;
};

export const OFFLINE_UNSUPPORTED = "OfflineUnsupported" as const;
const unsupported = (what: string) => new EmberError(OFFLINE_UNSUPPORTED, `${what} is not available in queries run offline`);

const tableRuntimes = new WeakMap<SchemaManifest, { tables: Map<string, TableRuntime>; prefixes: Map<string, string> }>();

function runtimesOf(m: SchemaManifest) {
  let r = tableRuntimes.get(m);
  if (!r) {
    const tables = new Map<string, TableRuntime>();
    const prefixes = new Map<string, string>();
    for (const [name, t] of Object.entries(m.tables)) {
      const layout = tableLayout(name, t);
      tables.set(name, { name, manifest: t, layout, decode: (row: SqlRow) => decodeRow(layout, row) });
      prefixes.set(t.idPrefix, name);
    }
    r = { tables, prefixes };
    tableRuntimes.set(m, r);
  }
  return r;
}

/** The table an id belongs to in this schema (foreign ids: through `foreign`, the shard's map), or undefined. */
export function localTableOfId(m: SchemaManifest, id: unknown, foreign?: ForeignIds): string | undefined {
  const prefix = idPrefix(id);
  if (prefix !== undefined) return runtimesOf(m).prefixes.get(prefix);
  return typeof id === "string" ? foreignTableOf(foreign, id) : undefined;
}

/**
 * Id resolution for a local run. A foreign id (an import kept it) resolves through `foreign` when the caller has the
 * shard's map; without it, through the replica (the table that holds the document). One that neither knows is accepted for any
 * `v.id(...)`, as in the shard (foreignIds.ts "Unknown numbers"), which checks it again.
 */
export function localIds(m: SchemaManifest, foreign: ForeignIds | undefined, get: (table: string, id: string) => Doc | null) {
  const found = new Map<string, string | undefined>();
  const tableOfId = (id: string): string | undefined => {
    const t = localTableOfId(m, id, foreign);
    if (t !== undefined || !isForeignId(id) || foreign?.convex) return t;
    if (!found.has(id)) found.set(id, Object.keys(m.tables).find((name) => get(name, id) !== null));
    return found.get(id);
  };
  // (`mayBeOf`: whether it can be an id of `table`: `db.normalizeId`, and the forms that name their table.)
  const mayBeOf = (id: string, table: string): boolean => (tableOfId(id) ?? (isForeignId(id) ? table : undefined)) === table;
  return { tableOfId, acceptId: isForeignId, mayBeOf };
}

/**
 * A locally runnable query: a public `query(...)` definition (the same object the server registers). Mutations,
 * actions and internal functions are refused: only pure db-read queries run on the client.
 */
export function assertLocalQuery(name: string, fn: unknown): asserts fn is AnyRegisteredFunction {
  if (!isRegisteredFunction(fn) || fn.type !== "query") throw new EmberError("InvalidFunction", `${name}: only query() definitions can run offline`);
  if ((fn as AnyRegisteredFunction).visibility !== "public") throw new EmberError("InvalidFunction", `${name}: internal queries cannot run offline`);
}

/** `{ "mod:fn": query }` or modules `{ mod: { fn: query } }` → name → query, checked with `assertLocalQuery`. */
export function localQueryRegistry(queries: unknown): Map<string, AnyRegisteredFunction> {
  const out = new Map<string, AnyRegisteredFunction>();
  for (const [name, fn] of flattenFunctions(queries ?? {})) {
    assertLocalQuery(name, fn);
    out.set(name, fn);
  }
  return out;
}

/**
 * Runs a registered query handler over a replica. Synchronous; throws like `engine.runQuery`. The handler gets copies of
 * the documents (as the server's gets rows just decoded), so what it changes in them stays in its result: the reader's
 * own may be the replica itself, or what is on screen.
 */
export function runLocalQuery(fn: AnyRegisteredFunction, args: unknown, o: LocalQueryOptions): { value: unknown; readSet: ReadSet } {
  assertLocalQuery("(local)", fn);
  const m = o.schema.manifest;
  const { tables } = runtimesOf(m);
  const { tableOfId, acceptId, mayBeOf } = localIds(m, o.foreignIds, (t, id) => o.reader.get(t, id));
  // (A copy: a watched query runs again with the same arguments.)
  const a = withDefaults(fn.args, handOver(args ?? {}));
  const ra = validate(fn.args, a, { tableOfId, acceptId });
  if (!ra.ok) throw new EmberError("ValidationError", `Invalid arguments: ${ra.path}: ${ra.message}`, { path: ra.path, issues: [{ path: ra.path, message: ra.message }] });

  // A replica counts documents (it has no SQLite rows to bill): the function's own `limits.documentsRead`, else the
  // default (the project's `defineApp({ limits })` is not known on the client).
  const limit = o.rowsRead ?? fn.limits?.documentsRead ?? DEFAULT_LIMITS.documentsRead;
  let read = 0;
  const count = (n: number) => {
    read += n;
    if (read > limit) throw new EmberError("TooManyDocumentsRead", `Too many documents read in one transaction (limit ${limit})`);
  };
  const table = (name: string) => {
    const t = tables.get(name);
    if (!t) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(name)}`);
    return t;
  };
  const readSet: ReadSet = [];
  /** A foreign id no table of the replica holds (yet): watched in every table, so its arrival re-runs the query. */
  const watchEverywhere = (id: string, k: Uint8Array): void => {
    if (isForeignId(id)) for (const name of Object.keys(m.tables)) readSet.push({ table: name, index: "by_id", lo: k, hi: Uint8Array.from([...k, 0]), kind: "db" });
  };
  const getById = (id: string): Doc | null => {
    if (typeof id !== "string") throw new EmberError("ValidationError", "db.get() needs an id string");
    const t = tableOfId(id);
    const k = docKey({ _id: id } as Doc, ["_id"]);
    if (!t) {
      watchEverywhere(id, k);
      return null;
    }
    // A point read, recorded as the engine does, so a watched local result re-runs when this row changes.
    readSet.push({ table: t, index: "by_id", lo: k, hi: Uint8Array.from([...k, 0]), kind: "db" });
    const doc = o.reader.get(t, id);
    count(doc ? 1 : 0);
    return handOver(doc) as Doc | null;
  };
  const env: QueryEnv = {
    scan: (t, index, lo, hi, asc, n) => {
      const rows = o.reader.scan(t.name, index, lo, hi, asc, n);
      count(rows.length);
      // (Named: `key` is a getter of the class of a SQL row, which a spread leaves out.)
      return rows.map((r) => ({ key: r.key, doc: handOver(r.doc) as Doc }));
    },
    pluginQuery: (kind, t, spec, arg) => {
      if (!o.reader.pluginQuery) throw unsupported(`${kind.kind} index ${t.name}.${spec.name}`);
      const out = o.reader.pluginQuery(t.name, kind, spec, arg);
      count(out.docs.length);
      return { ...out, docs: out.docs.map((d) => handOver(d) as Doc) };
    },
    table,
    readSet,
    isStaged: () => false,
    kinds: o.schema.indexKinds,
    getById,
  };
  const db = {
    // `get(id)` or `get(table, id)`, as the engine's (an id of the shard's that no table here holds yet reads as `get(id)`).
    get(id: string): Doc | null {
      return getById(isTableFirst(arguments, 2, (t) => tables.has(t)) ? idOfTable("get", arguments, 2, table, mayBeOf) : id);
    },
    query: (name: string) => QueryImpl.of(env, table(name)),
    normalizeId: (name: string, id: string) => {
      if (!Object.hasOwn(m.tables, name) || typeof id !== "string" || !mayBeOf(id, name)) return null;
      if (tableOfId(id) === undefined) watchEverywhere(id, docKey({ _id: id } as Doc, ["_id"]));
      return id;
    },
    aggregate: () => {
      throw unsupported("ctx.db.aggregate");
    },
    sql: () => {
      throw unsupported("ctx.db.sql");
    },
  };
  const storage = {
    getUrl: () => {
      throw unsupported("ctx.storage");
    },
    getMetadata: () => {
      throw unsupported("ctx.storage");
    },
  };
  const blobs = {
    url: () => {
      throw unsupported("ctx.blobs");
    },
  };
  const identity = o.identity ?? null;
  // Component calls need the component's tables and code, which a replica does not have.
  const runQuery = () => {
    throw unsupported("ctx.runQuery");
  };
  // A replica has no job table: job state is the server's.
  const scheduler = {
    get: () => {
      throw unsupported("ctx.scheduler.get");
    },
    list: () => {
      throw unsupported("ctx.scheduler.list");
    },
  };
  // The server's transaction budget: a replica has none.
  const meta = {
    getTransactionMetrics: () => {
      throw unsupported("ctx.meta.getTransactionMetrics");
    },
  };
  const user = (): never => {
    throw unsupported("ctx.auth.user");
  };
  const ctx = { db, auth: authApi(identity, undefined, user), fail: failApi(fn), now: o.now ?? Date.now(), storage, blobs, scheduler, runQuery, meta };
  // `authorize` (a query whose result is shared by every authorized caller) runs first here too: same outcome.
  if (fn.authorize) {
    const { authorize } = fn;
    const r = syncRun("authorize", "(local)", () => authorize(ctx, handOver(a)));
    if (r && typeof (r as PromiseLike<unknown>).then === "function") {
      Promise.resolve(r).catch(() => {});
      throw new EmberError("AsyncHandler", "query authorize must be synchronous");
    }
  }
  const value = answerOf(syncRun("query", "(local)", () => fn.handler(ctx, a)));
  if (value && typeof (value as PromiseLike<unknown>).then === "function") {
    Promise.resolve(value).catch(() => {});
    throw new EmberError("AsyncHandler", "query handlers must be synchronous");
  }
  if (fn.returns) {
    const rr = validate(fn.returns, value, { tableOfId: anyForeign(tableOfId), acceptId, blobs: "reference" });
    if (!rr.ok) throw new EmberError("ValidationError", `Invalid return value: ${rr.path}: ${rr.message}`, { path: rr.path });
  }
  return { value, readSet };
}

/**
 * A replica row change for `localReadSetMatches`. `before: undefined` means the previous version is unknown (the
 * row may have left any range of its table), so every entry of the table matches.
 */
export type LocalRowChange = { table: string; id: string; before: Doc | null | undefined; after: Doc | null };

/**
 * Whether replica changes may affect a local result that recorded `readSet` (no false negatives): the engine's
 * matching (index ranges + `.filter()` expressions, plugin `matchesChange`) applied to local row changes.
 */
export function localReadSetMatches(schema: LocalSchema, readSet: ReadSet, changes: readonly LocalRowChange[]): boolean {
  const m = schema.manifest;
  const helpers = { field: (doc: Doc, path: string) => fieldOf(doc, path) };
  for (const change of changes) {
    const keyCache = new Map<string, [Uint8Array | null, Uint8Array | null]>();
    for (const entry of readSet) {
      if (entry.table !== change.table) continue;
      if (change.before === undefined) return true;
      if (entry.kind === "db") {
        const fields = readSetFields(m, entry.table, entry.index);
        if (!fields) return true;
        let keys = keyCache.get(entry.index);
        if (!keys) {
          const sparse = readSetSparse(m, entry.table, entry.index);
          keys = [change.before ? indexKey(change.before, fields, sparse) : null, change.after ? indexKey(change.after, fields, sparse) : null];
          keyCache.set(entry.index, keys);
        }
        const [kb, ka] = keys;
        if (kb && inKeyRange(kb, entry.lo, entry.hi) && passes(entry.filter, change.before!)) return true;
        if (ka && inKeyRange(ka, entry.lo, entry.hi) && passes(entry.filter, change.after!)) return true;
      } else {
        const kind = schema.indexKinds.get(entry.kind);
        if (!kind?.matchesChange || kind.matchesChange(entry, change as RowChange, helpers)) return true;
      }
    }
  }
  return false;
}

// ------------------------------------------------------------------------------------------------ replicated docs

/**
 * Complete documents of the schema found in a query result (arrays, `{page}`, nested objects): plain objects with
 * a string `_id` of a known table, a number `_creationTime`, and fields that validate against the table's document
 * shape (so projections and computed objects are skipped). These are what an offline store replicates. Imported
 * (foreign) ids name a table only through `foreign`, the shard's map: without it such documents are not found here
 * (never stored as rows under a guessed table).
 */
export function documentsIn(m: SchemaManifest, value: unknown, max = 100_000, foreign?: ForeignIds): Array<{ table: string; doc: Doc }> {
  const out: Array<{ table: string; doc: Doc }> = [];
  const seen = new Set<string>();
  const walk = (x: unknown, depth: number) => {
    if (out.length >= max || depth > 8) return;
    if (Array.isArray(x)) {
      for (const y of x) walk(y, depth + 1);
      return;
    }
    if (!isPlainObject(x)) return;
    const id = x._id;
    const table = typeof id === "string" && typeof x._creationTime === "number" ? localTableOfId(m, id, foreign) : undefined;
    if (table) {
      // A union table's document matches one of its variants (a computed object mixing two is not a stored document).
      if (!seen.has(id as string) && isDocumentOf(writeShapeOf(m.tables[table]!), x)) {
        seen.add(id as string);
        out.push({ table, doc: x as Doc });
      }
    }
    // A document may embed other complete documents (e.g. a joined row as a field), so its fields are walked too.
    for (const y of Object.values(x)) walk(y, depth + 1);
  };
  walk(value, 0);
  return out;
}

function isDocumentOf(shape: Shape, x: Record<string, unknown>): boolean {
  const { _id, _creationTime, ...fields } = x;
  return validate(shape, fields, { blobs: "reference" }).ok;
}

// ------------------------------------------------------------------------------------------------ local SQLite

/**
 * Brings a local SQLite to the schema with the server's planner and DDL (FTS5 included). A migration the planner
 * refuses (incompatible change with rows present) wipes the replica instead: it is a cache, the server resends it.
 * Staged indexes are backfilled right away. Returns whether the replica was reset.
 */
export function prepareLocalDatabase(driver: SqlDriver, schema0: LocalSchema): { reset: boolean } {
  // External indexes (Vectorize, AI Search) are server-side only: a replica never fills their outbox.
  const kinds = new Map<string, IndexKind>();
  for (const [k, kind] of schema0.indexKinds) {
    if (!isExternalKind(kind)) kinds.set(k, kind);
    else {
      const { backfill: _skip, ...rest } = kind;
      kinds.set(k, rest);
    }
  }
  const schema: LocalSchema = { manifest: schema0.manifest, indexKinds: kinds };
  let reset = false;
  if (storedVersion(driver) !== schema.manifest.version) {
    // A replica keeps no file references: what a type change would do to their counts is the server's to refuse.
    const plan = planMigration(driver, schema.manifest, schema.indexKinds, { countsFiles: false });
    if (!plan.ok) {
      wipeLocalDatabase(driver);
      reset = true;
    }
    const fresh = plan.ok ? plan : planMigration(driver, schema.manifest, schema.indexKinds);
    if (!fresh.ok) throw new EmberError("MigrationRefused", `cannot prepare the local replica even after a reset: ${fresh.steps.filter((s) => s.op === "refuse").map((s) => `${s.table}: ${s.reason}`).join("; ")}`);
    applyMigration(driver, fresh, schema.manifest);
  }
  while (!backfillStep(driver, schema.manifest, schema.indexKinds, 2000).done) {
    /* local backfill runs to completion */
  }
  return { reset };
}

/**
 * Drops every table (virtual tables first; their shadow tables and triggers go with them). Not those of the main database of an offline
 * storage, which can be in the same file (packages/offline `sqlite.ts`): the mutations in it are on no server.
 */
export function wipeLocalDatabase(driver: SqlDriver): void {
  driver.transaction(() => {
    const names = (where: string) =>
      driver.exec(`SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' AND name NOT IN ('_ember_local_meta', '_ember_local_pending', '_ember_local_shards') AND ${where}`).rows.map((r) => String(r.name));
    for (const n of names(`sql LIKE 'CREATE VIRTUAL TABLE%'`)) driver.exec(`DROP TABLE IF EXISTS ${q(n)}`);
    for (const n of names(`1`)) driver.exec(`DROP TABLE IF EXISTS ${q(n)}`);
  });
}

/**
 * Deletes every row that Ember stored in a database of `prepareLocalDatabase`, in the caller's transaction: also of the tables that left
 * the schema, of those that only a newer version of the app has (another tab), and the groups that a backfill put in an aggregate's
 * tables. The tables stay: another connection may use them. One that no schema of this database named is not Ember's, and is left alone,
 * as is one with such a name and other columns: the app may have put its own where Ember's was.
 */
export function emptyLocalDatabase(driver: SqlDriver, schema: LocalSchema): void {
  const empty = (name: string, ...columns: string[]) => {
    const has = new Set(driver.exec(`SELECT name FROM pragma_table_info(?)`, name).rows.map((r) => String(r.name)));
    if (columns.every((c) => has.has(c))) driver.exec(`DELETE FROM ${q(name)}`);
  };
  // (Both lists, and not one over the other: each version of a table may have aggregates that the other one does not name.)
  for (const [table, t] of [...Object.entries(tablesEverIn(driver)), ...Object.entries(schema.manifest.tables)]) {
    empty(table, "_rowid", "_id", "_creationTime");
    for (const a of aggregatesOf(t)) {
      const groups = aggregateTable(table, a.name);
      empty(groups, "key", "count", "v");
      empty(`${groups}__mm`, "key", "n");
    }
  }
}

/** `LocalReader` over a local SQLite prepared with `prepareLocalDatabase`: the server's SQL (and FTS5). */
export function sqlLocalReader(driver: SqlDriver, schema: LocalSchema): LocalReader {
  const { tables } = runtimesOf(schema.manifest);
  const exec = (sql: string, ...params: SqlValue[]) => driver.exec(sql, ...params).rows;
  const t = (name: string) => tables.get(name)!;
  return {
    scan: (table, index, lo, hi, asc, limit) => sqlScan(exec, t(table), index, lo, hi, asc, limit),
    get: (table, id) => {
      const row = exec(`SELECT * FROM ${q(table)} WHERE "_id" = ?`, id)[0];
      return row ? t(table).decode(row) : null;
    },
    pluginQuery: (table, kind, spec, arg) => sqlPluginQuery(exec, kind, t(table), spec, arg),
  };
}

/**
 * Writes replicated documents into a local SQLite with the server's row codec and index keys (`_id` and
 * `_creationTime` kept as sent). FTS5 triggers follow the rows. Aggregates and file refcounts are not maintained.
 */
export function sqlReplicaWriter(driver: SqlDriver, schema: LocalSchema) {
  const { tables } = runtimesOf(schema.manifest);
  const keyed = new Map<string, StoredKey[]>();
  const keysOf = (name: string) => {
    let k = keyed.get(name);
    if (!k) keyed.set(name, (k = storedKeys(schema.manifest.tables[name]!, CLASSIC_STORAGE)));
    return k;
  };
  const CHUNK = 90;
  return {
    upsert(table: string, doc: Doc): void {
      const t = tables.get(table);
      if (!t) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(table)}`);
      const values: Array<[string, SqlValue]> = [["_creationTime", doc._creationTime], ...Object.entries(encodeFields(t.layout, doc))];
      for (const k of keysOf(table)) values.push([k.column, storedKeyOf(k, doc)]);
      const cur = driver.exec(`SELECT "_rowid" FROM ${q(table)} WHERE "_id" = ?`, doc._id).rows[0];
      let rowid: number;
      let rest = values;
      if (cur) rowid = Number(cur._rowid);
      else {
        const first = values.slice(0, CHUNK);
        const r = driver.exec(
          `INSERT INTO ${q(table)} ("_id", ${first.map(([c]) => q(c)).join(", ")}) VALUES (?, ${first.map(() => "?").join(", ")}) RETURNING "_rowid"`,
          doc._id,
          ...first.map(([, x]) => x),
        );
        rowid = Number(r.rows[0]!._rowid);
        rest = values.slice(CHUNK);
      }
      for (let i = 0; i < rest.length; i += CHUNK) {
        const part = rest.slice(i, i + CHUNK);
        driver.exec(`UPDATE ${q(table)} SET ${part.map(([c]) => `${q(c)} = ?`).join(", ")} WHERE "_rowid" = ?`, ...part.map(([, x]) => x), rowid);
      }
    },
    delete(table: string, id: string): void {
      if (!tables.has(table)) return;
      driver.exec(`DELETE FROM ${q(table)} WHERE "_id" = ?`, id);
    },
  };
}

// ------------------------------------------------------------------------------------------------ search without FTS5

type SearchConfig = { searchField: string; filterFields: string[]; tokenizer: "unicode61" | "trigram" };
const normalize = (s: string) => s.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase();

/**
 * `withSearchIndex` over plain documents, for stores without FTS5 (IndexedDB). Same query surface and matching
 * as the FTS5 plugin (tokens like `unicode61 remove_diacritics 2`, OR of terms, last term as a prefix; or a
 * trigram substring), `.eq()` filters, at most 1024 results. Ranked by BM25 (k1 1.2, b 0.75) computed over
 * `docs`, so the order can differ from FTS5's when the replica holds only part of the table.
 */
export function jsSearch(docs: Doc[], spec: IndexSpec, build: (q: any) => unknown): { docs: Doc[]; data: unknown } {
  const { searchField, filterFields, tokenizer } = spec.config as unknown as SearchConfig;
  let text: string | undefined;
  const filters: Array<{ field: string; value: unknown }> = [];
  const b = {
    search(field: string, t: string) {
      if (field !== searchField) throw new Error(`search() must use ${searchField}`);
      if (typeof t !== "string") throw new Error("search() needs a string");
      text = t;
      return b;
    },
    eq(field: string, value: unknown) {
      if (!filterFields.includes(field)) throw new Error(`${field} is not a filter field of ${spec.name}`);
      filters.push({ field, value });
      return b;
    },
  };
  build(b);
  if (text === undefined) throw new Error(`withSearchIndex(${spec.name}): call q.search(...)`);
  const terms = tokenizer === "trigram" ? (text.trim().length >= 3 ? [text.trim()] : []) : [...new Set(tokenize(text))].slice(0, 16);
  const data = { searchField, tokenizer, terms, filters, resultIds: [] as string[] };
  if (!terms.length) return { docs: [], data };
  const pass = docs.filter((d) => filters.every((f) => compareValues(fieldOf(d, f.field), f.value) === 0));
  type Hit = { doc: Doc; tf: number[]; len: number };
  const hits: Hit[] = [];
  let totalLen = 0;
  for (const doc of pass) {
    const raw = fieldOf(doc, searchField);
    if (typeof raw !== "string") continue;
    if (tokenizer === "trigram") {
      const hay = normalize(raw);
      const needle = normalize(terms[0]!);
      let n = 0;
      for (let i = hay.indexOf(needle); i >= 0; i = hay.indexOf(needle, i + 1)) n++;
      totalLen += hay.length;
      if (n) hits.push({ doc, tf: [n], len: hay.length });
      continue;
    }
    const toks = tokenize(raw);
    totalLen += toks.length;
    const last = terms.length - 1;
    const tf = terms.map((t, i) => toks.filter((x) => (i === last ? x.startsWith(t) : x === t)).length);
    if (tf.some((n) => n > 0)) hits.push({ doc, tf, len: toks.length });
  }
  const n = pass.length || 1;
  const avg = totalLen / n || 1;
  const idf = terms.map((_, i) => {
    const df = hits.filter((h) => h.tf[i]! > 0).length;
    return Math.log(1 + (n - df + 0.5) / (df + 0.5));
  });
  const score = (h: Hit) => h.tf.reduce((s, f, i) => s + (idf[i]! * f * 2.2) / (f + 1.2 * (0.25 + (0.75 * h.len) / avg)), 0);
  const ranked = hits
    .map((h) => ({ h, s: score(h) }))
    .sort((x, y) => y.s - x.s || x.h.doc._creationTime - y.h.doc._creationTime)
    .slice(0, 1024)
    .map((x) => x.h.doc);
  data.resultIds = ranked.map((d) => d._id);
  return { docs: ranked, data };
}
