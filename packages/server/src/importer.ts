// Raw import (PLAN §22 L4, contracts.md "Importing from Convex"): documents written as they came, ids and
// `_creationTime` included, into compact tables that count Convex's step of time (fine.ts, docs/design/compact-import.md), or into
// classic ones where a table cannot be that. Admin only (the runtime's import endpoint); it
// bypasses the per-transaction limits, triggers (L2) and rate limits, but validates every document against the
// schema. Derived state is rebuilt by `finish()`: aggregates and external indexes are re-staged (the alarm's backfill
// fills them), `_files` refcounts are recounted from the documents. Search (FTS5) follows each write through its
// SQLite triggers. Also: an order-independent hash of a table's documents (`ember import verify`).

import { encodeJsonStable, validate, valueSize, type ObjectShape, type ValidateOptions } from "@freecorps/ember-values";
import { aggregatesOf, AGGREGATE_KIND } from "./aggregate.ts";
import { BLOB_KEEP_BYTES, BLOB_MAX_BYTES, blobIds, blobPlan, BLOBS_KEPT, BLOBS_NEW, BYTES_TYPE, goneUpTo, makeBlobTables, refsOf, shapeHasBlobs, shapeHasRefs, TABLE_COLUMN, TEXT_TYPE, type BlobPlan } from "./blobs.ts";
import { writeShapeOf } from "./variants.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { CLASSIC_STORAGE, ownedObjects, storedKeyOf, storedKeys, type StoredKey } from "./ddl.ts";
import { EmberError } from "./errors.ts";
import { isExternalKind, outboxEnqueue } from "./external.ts";
import { blobKey, collectFiles, FILES_DDL, FILES_TABLE, fileKey, IS_BLOB, newStorageId, parseBlobKey, randomToken, shapeHasFiles, STORAGE_ID_PREFIX, wasDeleted } from "./files.ts";
import { checkE2eeDoc, e2eePlan, storedDocument, type E2eeManifest, type E2eeWritePlan } from "./e2ee.ts";
import { namedBodies } from "./e2ee-bodies.ts";
import { FOREIGN_IDS_META, mergeForeignIds, parseForeignIds, type ForeignIds } from "./foreignIds.ts";
import { parseId } from "./ids.ts";
import { finished, importCounting, importTooLarge, importWrote, openImport, settlesAt, touchedTables, touchTable, wasMissing, type OpenImport } from "./import-window.ts";
import { answeredLoad, checkLoad, closeLoad, cutInvalid, loadApplied, preparedBy, type ImportInvalid, type ImportLoad, type ImportLoadAnswer, type LoadClose, type LoadTicket } from "./import-load.ts";
import type { IndexKind } from "./indexKinds.ts";
import { decodeRow, encodeFields, tableLayout, type Layout } from "./layout.ts";
import type { ColdLine, ColdMark } from "./cold.ts";
import { countMoved, forgetMoved, movedTimes, placesFor, rememberMoved, toFine, type TakenRuns } from "./fine.ts";
import { classicTables, toClassic, unpinClassic } from "./migrate.ts";
import { IMPORT_TIME_END, readStorage, rowidOfId, selectByIds, timeOf, timeSql, type TableStorage } from "./storage.ts";
import { countable, jsonChunks, RECOUNT_MAX_ROWS, recountFiles, restageIndex, type MissingFiles } from "./rebuild.ts";
import { REPLICATED_SOURCE } from "./replica.ts";
import { misplaced } from "./shard-key.ts";
import type { SchemaManifest, TableManifest } from "./schema.ts";
import { sha256 } from "./sha256.ts";
import { OLD_BODY, STORAGE_ID_RE } from "./storage-ids.ts";
import type { Doc, RowChange } from "./types.ts";

/** Bodies in one page of an export: each may bring `BLOB_KEEP_BYTES`, 4 MB together. */
const BLOB_PAGE_ROWS = 256;

export type { ImportInvalid };
export type ImportBatchResult = { written: number; invalid: ImportInvalid[] };
export type ImportFileRow = { id: string; sha256: string; size: number; contentType: string | null; createdAt: number; /** `CollectFile`, of a file that was stored with it. */ collect?: "unused" };
/** A body of a `v.blob()` field, with its id. `text`: written as a string. `table`: where it was first written. */
export type ImportBlobRow = { id: string; size: number; text: boolean; table: string | null; createdAt: number };
/**
 * A body to import: with its bytes (up to `BLOB_KEEP_BYTES`) or the key of an object that holds them, put there for this call
 * (`newImportKey`). Without either it only asks whether the shard needs it.
 */
export type ImportBody = ImportBlobRow & { bytes?: Uint8Array; key?: string };
/** `need`: the ids whose content has to be sent. */
export type ImportBodiesResult = { written: number; need: string[] };
/** `inR2`: the bodies that are there already, by their row. Whoever has the bucket looks whether their objects are, too (`lost`). */
export type ImportBodiesTurn = ImportBodiesResult & { inR2: Array<{ id: string; key: string }> };
/** A row of `_files` whose file the app deleted, until its GC turn. */
const LET_GO = wasDeleted(`${q(FILES_TABLE)}."id"`);
/** `here`: those of `deleted` that the shard has all the same, and keeps. Only for a call that has `deleted`; an older runtime does not say it. */
export type ImportFilesResult = { written: number; here?: string[] };
/** `missingFiles`: files that documents of the shard name and that it does not have. Absent when there is none, when nothing was counted, and from an older runtime. */
/** `moved`: imported documents of the shard whose `_creationTime` another one had, so that they are a step of 0.24 µs or a few behind it. Absent: none, or an older runtime. */
export type ImportFinishResult = { staged: Array<{ table: string; index: string }>; refcounts: number | null; missingFiles?: MissingFiles; moved?: number };
export type ImportHashPage = { count: number; sum: string; next: number | null };
/** Partial hashes of the tables that this page reached (`DocSetHash.merge`). `next`: the place to go on from (`after`), or null after the last one. */
export type ImportHashesPage = { tables: Array<{ table: string; count: number; sum: string }>; next: string | null };
/** What a request of a plan (`load`) tells its caller on the way, in its transaction. */
export type ImportLoadSteps = {
  /** It is new: it is about to be written. */
  begins?: () => void;
  /** Tables were made ones for imported documents. What `begin` answers. */
  prepared?: (r: { converted: string[]; staged?: true }) => void;
  /** Before the documents of a table: who hears of what changes in it. */
  changes?: (table: string) => ImportChanges | undefined;
  /** After them. */
  wrote?: (table: string) => void;
};
/** `refs`: the ids of the files and bodies that these documents name, by the shard's own schema. */
export type ImportExportPage = { docs: unknown[]; next: number | null; refs?: string[]; /** Files that these documents name and that the app deleted (`DeleteInUse`): in no `refs`. */ deleted?: string[] };
export type ImportMeta = { foreignIds: ForeignIds | null; classicTables: string[]; tables: Array<{ name: string; rows: number }>; files: number; /** Bodies of `v.blob()` fields. Absent: there are none. */ blobs?: number; /** Tables of projections that have rows here. They are left out: the rows are other shards', and come back by themselves. */ projections?: string[]; /** Copies that have rows here (replica tables, and `.replicated()` tables outside `global:main`): left out too. */ copies?: string[]; /** Its archive of old rows (`.retain()`), whose documents are not among `rows`; absent: the shard has none, or the caller did not ask. */ cold?: ColdMark };
/**
 * A page of the old rows that are in R2, for an export. `without`: tables that the schema has no more, whose documents are left out, and
 * `withoutFields` the same of fields (only in the archive can a document have one still): no import would take them.
 */
export type ImportColdPage = { docs: ColdLine[]; refs: string[]; deleted?: string[]; without?: string[]; withoutFields?: Array<{ table: string; field: string; documents: number }> };
/**
 * Called inside a batch's transaction, after its writes, with one change per document it changed (`before`/`after` as
 * stored; a document written again unchanged is left out), when there is one. A throw rolls the whole batch back. The
 * runtime passes it for `global:main`'s `.replicated()` tables, which log their changes as a commit does (#371).
 */
export type ImportChanges = (changes: RowChange[]) => void;

export interface ImporterDeps {
  driver: SqlDriver;
  manifest: SchemaManifest;
  kinds: ReadonlyMap<string, IndexKind>;
  documentSize: number;
  blobGraceMs?: number;
  shard: () => string | null | undefined;
  /** The engine's `shardName`: what decides whether a `.replicated()` table is written here. */
  shardName: () => string | null | undefined;
  /** The engine's `tableOfId` (Ember prefixes, then the foreign map). */
  tableOfId: (id: string) => string | undefined;
  /** Of an id inside a document that `tableOfId` does not know: whether it may name a table that this shard has not heard of. */
  acceptId: (id: string) => boolean;
  ensureMigrated: () => void;
  /** Whether new tables of this shard may be of key format 4, as those for imported documents are. */
  fine: () => boolean;
  /** Re-reads storage, staged windows and the foreign map after a call changed them. */
  refresh: () => void;
  /** Whether rows of the table, or of its group, are in the shard's archive. */
  archived: (table: string) => boolean;
  /** The import wrote rows of this table. */
  wrote: (table: string) => void;
}

// ------------------------------------------------------------------------------------------------ hashing

/** SHA-256 of a document's canonical JSON (`encodeJsonStable`: sorted keys, tagged bigint/bytes). */
export function docDigest(doc: Record<string, unknown>): Uint8Array {
  return sha256(new TextEncoder().encode(encodeJsonStable(doc)));
}

/**
 * Order-independent hash of a set of documents: the sum, mod 2^128, of the first 16 bytes of each digest (a sum, not
 * a XOR: two copies of a document do not cancel out). The shard and `ember import verify` compute the same one.
 */
export class DocSetHash {
  count = 0;
  /** The sum, 32 bits in each, the highest first. */
  private readonly acc = new Uint32Array(4);
  add(doc: Record<string, unknown>): void {
    this.addDigest(docDigest(doc));
  }
  /** A document by its `docDigest`, for a caller that has a faster SHA-256 than the engine's. */
  addDigest(d: Uint8Array): void {
    this.plus((i) => ((d[4 * i]! << 24) | (d[4 * i + 1]! << 16) | (d[4 * i + 2]! << 8) | d[4 * i + 3]!) >>> 0);
    this.count++;
  }
  /** Adds a partial hash (`{ count, sum }` of another page). */
  merge(p: { count: number; sum: string }): void {
    if (!/^[0-9a-f]{1,32}$/.test(p.sum)) throw new Error(`not the sum of a DocSetHash: ${JSON.stringify(p.sum)}`);
    const sum = p.sum.padStart(32, "0");
    this.plus((i) => parseInt(sum.slice(8 * i, 8 * i + 8), 16));
    this.count += p.count;
  }
  private plus(part: (i: number) => number): void {
    let carry = 0;
    for (let i = 3; i >= 0; i--) {
      const x = this.acc[i]! + part(i) + carry;
      this.acc[i] = x;
      carry = x >= 2 ** 32 ? 1 : 0;
    }
  }
  get sum(): string {
    return Array.from(this.acc, (x) => x.toString(16).padStart(8, "0")).join("");
  }
}

/** What `ember import verify` hashes for a `_storage` entry (the shard: from `_files`). */
export const storageDigestDoc = (r: { id: string; sha256: string | null; size: number | null; contentType: string | null }) => ({
  _id: r.id,
  sha256: r.sha256,
  size: r.size,
  contentType: r.contentType,
});

// ------------------------------------------------------------------------------------------------ importer

/**
 * An imported document as the shard writes it, or why it is refused. The one check of the import: the shard runs it
 * on every document, `ember import convex --dry-run` and `ember import verify` on the documents they recompute.
 *
 * `t` is the table's manifest entry, whole: its plaintext `document`, its `.e2ee()` (`_e2ee` and `_bi_*` are then
 * imported, with the engine's checks) and a union table's `variants` (the document must match one,
 * docs/design/union-tables.md). Taking the entry rather than its parts keeps a caller from checking a document
 * against part of the table (Gitar, #472).
 *
 * `acceptId`: the shard's, for the ids inside a document: its map may lack the number of a table it never had a row of (foreignIds.ts). The
 * check of a whole snapshot has every number, and gives none. The document's own `_id` always needs its table.
 *
 * `shard`: where it is to be written. A `.shard()` table's document has that shard's key (`misplaced`).
 */
export function checkImportDoc(
  table: string,
  t: Pick<TableManifest, "document" | "variants" | "e2ee" | "shard">,
  raw: unknown,
  o: { tableOfId: (id: string) => string | undefined; acceptId?: (id: string) => boolean; documentSize: number; shard?: string | null | undefined },
): Doc | string {
  const { document: shape, e2ee } = t;
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) return "expected a document object";
  const { _id: id, _creationTime: ct, ...rest } = raw as Record<string, unknown>;
  if (typeof id !== "string" || !id) return "_id must be a string";
  const owner = o.tableOfId(id);
  if (owner !== table) {
    return parseId(id) || owner
      ? `_id ${id} is an id of ${owner ?? "another table"}, not ${table}`
      : `_id ${id} is not an Ember id nor a foreign id of an imported table (missing from the table-number map?)`;
  }
  if (typeof ct !== "number" || !Number.isFinite(ct) || ct < 0) return "_creationTime must be a finite number of ms";
  if (ct >= IMPORT_TIME_END) return `_creationTime ${ct} is after 2039-09-06, the last day that can be imported`;
  const ids: ValidateOptions = { tableOfId: o.tableOfId, ...(o.acceptId ? { acceptId: o.acceptId } : {}), blobs: "reference" };
  let fields = shape.fields;
  if (e2ee) {
    // The engine's own checks (e2ee.ts): an imported document mixes no field in clear with `_e2ee` either.
    const bad = checkE2eeDoc(importPlan(table, shape, e2ee), rest, ids);
    if (bad) return `${bad.path}: ${bad.message}`;
    // Of the checks of sealed bodies, the one that a document alone can have (docs/design/blob-fields.md §10).
    const odd = namedBodies(importPlan(table, shape, e2ee), rest);
    if (odd) return `${odd.path}: ${odd.message}`;
    fields = storedDocument(shape, e2ee).fields;
  } else {
    for (const k of Object.keys(rest)) if (k.startsWith("_")) return `system field ${k} cannot be imported`;
    const r = validate(writeShapeOf(t), rest, ids);
    if (!r.ok) return `${r.path}: ${r.message}`;
  }
  const place = misplaced(table, t, rest, o.shard);
  if (place) return place.message;
  const blobs = blobPlanOf(shape);
  const odd = blobs && blobIds(blobs, rest).find((x) => !STORAGE_ID_RE.test(x));
  if (odd !== undefined) return `${JSON.stringify(odd)} is not the id of a v.blob() body`;
  const size = valueSize(rest);
  if (size > o.documentSize) return `document is ${size} bytes (limit ${o.documentSize})`;
  const doc: Record<string, unknown> = { _id: id, _creationTime: ct };
  for (const f of Object.keys(fields)) if (rest[f] !== undefined) doc[f] = rest[f];
  return doc as Doc;
}

const blobPlans = new WeakMap<ObjectShape, { plan: BlobPlan | undefined }>();
const blobPlanOf = (shape: ObjectShape): BlobPlan | undefined => {
  let p = blobPlans.get(shape);
  if (!p) blobPlans.set(shape, (p = { plan: blobPlan([shape]) }));
  return p.plan;
};

/** One plan per (manifest, shape, table): a plan captures all three (its messages name the table). */
const importPlans = new WeakMap<E2eeManifest, WeakMap<ObjectShape, Map<string, E2eeWritePlan>>>();
const importPlan = (table: string, shape: ObjectShape, e: E2eeManifest): E2eeWritePlan => {
  let byShape = importPlans.get(e);
  if (!byShape) importPlans.set(e, (byShape = new WeakMap()));
  let byTable = byShape.get(shape);
  if (!byTable) byShape.set(shape, (byTable = new Map()));
  let p = byTable.get(table);
  if (!p) byTable.set(table, (p = e2eePlan(table, shape, e, shapeHasFiles(shape))));
  return p;
};

const hex = (b: Uint8Array) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

export class Importer {
  private readonly runs: TakenRuns = new Map();

  constructor(private readonly d: ImporterDeps) {}

  private rows(sql: string, ...p: SqlValue[]): SqlRow[] {
    return this.d.driver.exec(sql, ...p).rows;
  }

  private meta(key: string): string | undefined {
    const v = this.rows(`SELECT value FROM "_ember_meta" WHERE key = ?`, key)[0]?.value;
    return typeof v === "string" ? v : undefined;
  }

  private setMeta(key: string, value: string): void {
    this.d.driver.exec(`INSERT INTO "_ember_meta" ("key", "value") VALUES (?, ?) ON CONFLICT ("key") DO UPDATE SET "value" = excluded."value"`, key, value);
  }

  private appTable(table: string) {
    const t = this.d.manifest.tables[table];
    if (t?.projection) throw new EmberError("ValidationError", `${table} is the table of a projection: its rows are not imported. They come back by themselves, from the index buckets`);
    if (!t || table.includes("$")) throw new EmberError("ValidationError", `Unknown table ${JSON.stringify(table)} (only app tables are imported)`);
    return t;
  }

  /** Whether the rows that `table` has here are copies, which only the applier writes: the engine's rule for mutations (`writable`). */
  private isCopy(t: TableManifest): boolean {
    return t.replica !== undefined || (t.replicated !== undefined && this.d.shardName() !== REPLICATED_SOURCE);
  }

  /** Whether `documents` and `delete` refuse `table` here for that reason, whatever they are given. */
  copyHere(table: string): boolean {
    const t = this.d.manifest.tables[table];
    return t !== undefined && this.isCopy(t);
  }

  /** `appTable`, for a write. A row written in a copy would stay there and in no other shard: its source does not know of it. */
  private writtenHere(table: string) {
    const t = this.appTable(table);
    // (A document of the import could be in the archive already, and would then be in both.)
    if (this.d.archived(table)) throw new EmberError("ImportConflict", `${table} has documents in this shard's archive (.retain()), and nothing is imported beside them`, { table });
    if (!this.isCopy(t)) return t;
    const shard = this.d.shardName() ?? null;
    throw new EmberError(
      "ReadOnlyTable",
      t.replica
        ? `${table} is a replica table: its rows come from its source, and are not imported`
        : `${table} is a replicated table: import it in ${REPLICATED_SOURCE}, which sends its rows to the other shards; in ${shard ?? "this shard"} it is a copy`,
      { table, source: t.replica?.source ?? REPLICATED_SOURCE, shard },
    );
  }

  /** The foreign-id map of this shard. */
  foreignIds(): ForeignIds | undefined {
    this.d.ensureMigrated();
    return parseForeignIds(this.meta(FOREIGN_IDS_META));
  }

  /**
   * Prepares `tables` for documents with foreign ids: merges the table-number map (a number that names another table
   * already → `ImportConflict`) and makes each one a table for imported documents (`toFine`), or a classic one, pinned there, where it cannot
   * be that. Idempotent. `converted`: the tables that it wrote again; `staged`: indexes are left to fill.
   */
  begin(o: { foreignIds?: ForeignIds; tables: string[] }): { converted: string[]; staged?: true } {
    this.d.ensureMigrated();
    for (const t of o.tables) this.writtenHere(t);
    const converted = this.d.driver.transaction(() => {
      if (o.foreignIds) {
        const { merged, conflicts } = mergeForeignIds(parseForeignIds(this.meta(FOREIGN_IDS_META)), o.foreignIds);
        if (conflicts.length) throw new EmberError("ImportConflict", `This shard has foreign ids of another source: ${conflicts.join("; ")}`, { conflicts });
        for (const name of Object.values(merged.convex ?? {})) this.appTable(name);
        this.setMeta(FOREIGN_IDS_META, JSON.stringify(merged));
      }
      return o.tables.filter((t) => this.prepare(t));
    });
    this.runs.clear();
    this.d.refresh();
    const staged = converted.length > 0 && this.rows(`SELECT 1 AS x FROM "_ember_indexes" LIMIT 1`).length > 0;
    return { converted, ...(staged ? { staged } : {}) };
  }

  /**
   * A request of a plan: what `begin` and `documents` do for several tables, in one transaction, once. One that the shard has had gets the
   * answer of then, and one that comes late writes nothing (import-load.ts).
   */
  load(o: ImportLoad, steps: ImportLoadSteps = {}): ImportLoadAnswer {
    checkLoad(o);
    this.d.ensureMigrated();
    return this.d.driver.transaction(() => {
      const had = answeredLoad(this.d.driver, o);
      if (had) return had;
      steps.begins?.();
      const prepared = new Set(preparedBy(this.d.driver, o.plan));
      const names = [...new Set(o.tables.map((t) => t.table))];
      // (One that this plan prepared may be another table since: a deploy made it again.)
      const tables = names.filter((t) => !prepared.has(t) || !this.isBegun(t));
      if (tables.length || this.unknownNumbers(o.foreignIds)) {
        const r = this.begin({ ...(o.foreignIds ? { foreignIds: o.foreignIds } : {}), tables });
        steps.prepared?.(r);
      }
      const out = o.tables.map(({ table, docs }) => {
        const onChanges = steps.changes?.(table);
        const { written, invalid } = this.documents(table, docs, { ...(o.strict ? { strict: true } : {}), ...(onChanges ? { onChanges } : {}) });
        steps.wrote?.(table);
        return { table, written, invalid: invalid.map(cutInvalid) };
      });
      return loadApplied(this.d.driver, o, out, [...new Set([...prepared, ...names])], Date.now());
    });
  }

  /** What `load` would say without writing anything; null: it would write. */
  answered(t: LoadTicket): ImportLoadAnswer | null {
    return answeredLoad(this.d.driver, t);
  }

  /** Of a request without an answer: it was written, with this answer, or it never will be. Writes no document. */
  close(t: LoadClose): ImportLoadAnswer {
    return closeLoad(this.d.driver, t, Date.now());
  }

  /** Whether the shard's map lacks one of these numbers, or has it for another table. */
  private unknownNumbers(ids: ForeignIds | undefined): boolean {
    const have = parseForeignIds(this.meta(FOREIGN_IDS_META))?.convex ?? {};
    return Object.entries(ids?.convex ?? {}).some(([k, name]) => have[k] !== name);
  }

  /** Whether it wrote the table again. */
  private prepare(table: string): boolean {
    const t = this.d.manifest.tables[table]!;
    // (Copies have the ids and times of their source, in classic storage everywhere.)
    if (!t.replicated) {
      if (this.storage(table).perMs) return unpinClassic(this.d.driver, table), false;
      if (this.d.fine() && !("why" in toFine(this.d.driver, table, t, this.d.kinds, this.d.shardName()))) return true;
    }
    return toClassic(this.d.driver, table, t, this.d.kinds);
  }

  private storage(table: string): TableStorage {
    return readStorage((sql, ...p) => this.rows(sql, ...p), table);
  }

  /** The storage of a table that `begin` prepared, by its unit or its pin. */
  private begun(table: string): TableStorage {
    if (!this.isBegun(table)) throw new EmberError("ImportNotBegun", `Table ${table} was not prepared for import (call import begin first)`);
    return this.storage(table);
  }

  private isBegun(table: string): boolean {
    return this.storage(table).perMs !== undefined || classicTables(this.d.driver).has(table);
  }

  /**
   * Upserts documents into `table` (begun). Each one needs `_id` (an id of this table: Ember prefix or an imported
   * table number) and `_creationTime`; fields are validated against the schema. Invalid documents are reported and
   * skipped, unless `strict` (then nothing is written and `ValidationError` lists them). A file that one of them names
   * no longer waits for the collector (`keepFiles`).
   */
  documents(table: string, docs: unknown[], o: { strict?: boolean; onChanges?: ImportChanges } = {}): ImportBatchResult {
    this.d.ensureMigrated();
    const t = this.writtenHere(table);
    const storage = this.begun(table);
    const layout = tableLayout(table, t);
    const keys = storedKeys(t, storage);
    const invalid: ImportInvalid[] = [];
    const good: Doc[] = [];
    const checks = { tableOfId: this.d.tableOfId, acceptId: this.d.acceptId, documentSize: this.d.documentSize, shard: this.d.shardName() };
    docs.forEach((raw, index) => {
      const r = checkImportDoc(table, t, raw, checks);
      if (typeof r === "string") {
        const id = raw && typeof raw === "object" && typeof (raw as { _id?: unknown })._id === "string" ? ((raw as { _id: string })._id) : null;
        invalid.push({ index, id, message: r });
      } else good.push(r);
    });
    if (invalid.length && o.strict) {
      throw new EmberError("ValidationError", `${invalid.length} invalid document(s) for ${table}: ${invalid[0]!.message}`, { invalid: invalid.slice(0, 100) });
    }
    if (good.length) {
      this.d.driver.transaction(() => {
        const ids = o.onChanges ? [...new Set(good.map((d) => d._id as string))] : [];
        const before = o.onChanges ? this.docsById(table, layout, storage, ids) : null;
        if (storage.perMs) this.place(table, layout, storage, keys, good);
        else {
          this.upsert(table, layout, keys, good);
          forgetMoved(this.d.driver, table, good.map((d) => d._id));
        }
        if (shapeHasFiles(t.document)) this.keepFiles(new Set(good.flatMap((d) => collectFiles(layout.document, d))));
        this.keepBodies(layout.document, good);
        this.touch(table, shapeHasRefs(t.document));
        if (o.onChanges && before) {
          const after = this.docsById(table, layout, storage, ids);
          const changes: RowChange[] = [];
          for (const id of ids) {
            const b = before.get(id) ?? null;
            const a = after.get(id) ?? null;
            if (b && a && encodeJsonStable(b) === encodeJsonStable(a)) continue;
            changes.push({ table, id, before: b, after: a });
          }
          if (changes.length) o.onChanges(changes);
        }
      });
    }
    return { written: good.length, invalid };
  }

  /**
   * The files that written documents name, when the import does not bring them too (`--only`, a delta): `finish()` counts
   * the reference, but the collector's turn may come before it. One that the collector already holds refuses the batch,
   * as in `files()`: its object is about to be deleted. A file without a row is none of this call's: it may still come, and
   * `finish()` says which did not. One that a document names here and no document does at `finish()` stays for good: it
   * waits for the collector no more, and `finish()` starts the wait only of a file whose count goes down to 0. One that the app
   * deleted while documents named it (`DeleteInUse`) stays deleted, and refuses nothing.
   */
  private keepFiles(ids: ReadonlySet<string>): void {
    if (!ids.size) return;
    for (const s of FILES_DDL) this.d.driver.exec(s);
    for (const chunk of jsonChunks([...ids].map((x) => JSON.stringify(x)))) {
      const held = this.rows(`SELECT "id" FROM ${q(FILES_TABLE)} WHERE "id" IN (SELECT value FROM json_each(?)) AND "state" = 'deleting' AND NOT ${LET_GO} LIMIT 1`, chunk)[0];
      if (held) throw new EmberError("StorageError", `file ${String(held.id)}, which a document of this batch names, is being garbage collected; repeat the import shortly, and with the file's bytes`);
      this.d.driver.exec(
        `UPDATE ${q(FILES_TABLE)} SET "zero_since" = NULL, "updated_at" = ? WHERE "id" IN (SELECT value FROM json_each(?)) AND "state" IN ('pending', 'ready') AND "zero_since" IS NOT NULL AND NOT ${LET_GO}`,
        Date.now(), chunk,
      );
    }
  }

  /** The same for bodies: one that waits, and is not gone (`goneUpTo`), waits no more. `finish()` counts it, and starts its time if nobody names it then. */
  private keepBodies(shape: ObjectShape, docs: Doc[]): void {
    const plan = blobPlanOf(shape);
    const ids = plan && new Set(docs.flatMap((d) => blobIds(plan, d)));
    if (!ids?.size) return;
    const now = Date.now();
    const gone = goneUpTo((sql, ...p) => this.rows(sql, ...p), now, this.d.blobGraceMs);
    for (const chunk of jsonChunks([...ids].map((x) => JSON.stringify(x)))) {
      this.d.driver.exec(`UPDATE ${q(FILES_TABLE)} SET "zero_since" = NULL, "updated_at" = ? WHERE "id" IN (SELECT value FROM json_each(?)) AND ${IS_BLOB} AND "zero_since" > ?`, now, chunk, gone);
    }
  }

  /** Deletes documents by id (delta mode). Derived state follows at `finish()`. */
  delete(table: string, ids: string[], o: { onChanges?: ImportChanges } = {}): { deleted: number } {
    this.d.ensureMigrated();
    const t = this.writtenHere(table);
    const storage = this.begun(table);
    const list = ids.filter((x) => typeof x === "string");
    if (!list.length) return { deleted: 0 };
    return this.d.driver.transaction(() => {
      let deleted = 0;
      const before = o.onChanges ? this.docsById(table, tableLayout(table, t), storage, list) : null;
      const changes: RowChange[] = [];
      // (In compact storage only the ids of Ember are an index of the whole table.)
      const [by, those] = storage.compact ? ["_rowid", [...this.found(table, storage, list).values()].map((r) => String(r._rowid))] : ["_id", list.map((x) => JSON.stringify(x))];
      for (const chunk of jsonChunks(those)) {
        const r = this.rows(`DELETE FROM ${q(table)} WHERE ${q(by)} IN (SELECT value FROM json_each(?)) RETURNING "_id"`, chunk);
        deleted += r.length;
        if (before) for (const x of r) changes.push({ table, id: String(x._id), before: before.get(String(x._id)) ?? null, after: null });
        // External indexes (Vectorize, AI Search) drop a document their delivery no longer finds.
        for (const spec of t.indexes) if (isExternalKind(this.d.kinds.get(spec.kind))) for (const x of r) outboxEnqueue((s, ...p) => this.d.driver.exec(s, ...p), table, spec.name, String(x._id));
      }
      forgetMoved(this.d.driver, table, list);
      this.runs.delete(table);
      this.touch(table, shapeHasRefs(t.document));
      if (o.onChanges && changes.length) o.onChanges(changes);
      return { deleted };
    });
  }

  /**
   * `_files` rows for imported storage entries, keeping the original storage id: ready, content at the shard's
   * content-addressed key (the bytes are put there by the caller). Refcounts are recounted by `finish()`; a row no
   * document references is kept (as in the source, until `ctx.storage.delete`), not collected, unless it was stored with `collect`. That holds for a row that waited for
   * the collector, too: its turn may come before `finish()` counts the document that names the file again. So does one that the app had
   * deleted: with its bytes it is here again. `deleted`: files that the source no longer has and that its documents may still name
   * (`DeleteInUse`). One that is here stays.
   */
  files(rows: ImportFileRow[], deleted: readonly string[] = []): ImportFilesResult {
    this.d.ensureMigrated();
    const shard = this.d.shard();
    if (!shard) throw new EmberError("StorageError", "import files: the shard name is unknown");
    for (const s of FILES_DDL) this.d.driver.exec(s);
    return this.d.driver.transaction(() => {
      let written = 0;
      for (const r of rows) {
        if (typeof r.id !== "string" || !r.id || !/^[0-9a-f]{64}$/.test(r.sha256) || !Number.isSafeInteger(r.size) || r.size < 0) {
          throw new EmberError("ValidationError", `Invalid file row ${JSON.stringify(r.id)} (needs id, hex sha256, size)`);
        }
        // As `register` and `markReady` (FileStore): while a GC turn or an orphan sweep holds this key (a `deleting`
        // row), its object is about to be deleted, and a row written now would be left without it. The whole batch is
        // refused (nothing written); the caller repeats it once the delete is over.
        if (this.d.driver.exec(`SELECT 1 AS x FROM ${q(FILES_TABLE)} WHERE +"key" = ? AND "state" = 'deleting' LIMIT 1`, fileKey(shard, r.sha256)).rows.length) {
          throw new EmberError("StorageError", `the object of file ${r.id} is being garbage collected; repeat import/files shortly`);
        }
        // A file that is here without a mark is the app's: an export from before that puts none on it (`CollectFile`).
        const collect = r.collect === "unused" && !this.rows(`SELECT 1 AS x FROM ${q(FILES_TABLE)} WHERE "id" = ? AND NOT EXISTS (SELECT 1 FROM "_files_collect" AS c WHERE c."id" = ${q(FILES_TABLE)}."id")`, r.id).length;
        const at = Math.floor(Number.isFinite(r.createdAt) ? r.createdAt : Date.now());
        const token = hex(crypto.getRandomValues(new Uint8Array(24)));
        const { rows: done } = this.d.driver.exec(
          `INSERT INTO ${q(FILES_TABLE)} ("id", "sha256", "size", "content_type", "refcount", "state", "key", "etag", "token", "multipart", "created_at", "updated_at", "zero_since") ` +
            `VALUES (?, ?, ?, ?, 0, 'ready', ?, NULL, ?, 0, ?, ?, NULL) ON CONFLICT ("id") DO UPDATE SET "sha256" = excluded."sha256", "size" = excluded."size", ` +
            `"content_type" = excluded."content_type", "state" = 'ready', "key" = excluded."key", "updated_at" = excluded."updated_at", "zero_since" = NULL WHERE NOT (${IS_BLOB}) RETURNING 1 AS x`,
          r.id, r.sha256, r.size, r.contentType ?? null, fileKey(shard, r.sha256), token, at, Date.now(),
        );
        // A row that is there and stays as it is: a body of a `v.blob()` field, which must not become a file.
        if (!done.length) throw new EmberError("ValidationError", `import files: ${JSON.stringify(r.id)} is the id of a v.blob() body of this shard, not of a file`);
        this.d.driver.exec(`DELETE FROM "_files_deleted" WHERE "id" = ?`, r.id);
        this.d.driver.exec(collect ? `INSERT INTO "_files_collect" ("id", "until_named") VALUES (?, 0) ON CONFLICT ("id") DO UPDATE SET "until_named" = 0` : `DELETE FROM "_files_collect" WHERE "id" = ?`, r.id);
        written++;
      }
      if (!deleted.every((id) => typeof id === "string" && id)) throw new EmberError("ValidationError", "import files: `deleted` must be the ids of files");
      const here: string[] = [];
      for (const chunk of jsonChunks(deleted.map((id) => JSON.stringify(id)))) {
        this.d.driver.exec(`INSERT INTO "_files_deleted" ("id", "at") SELECT value, ? FROM json_each(?) WHERE NOT EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS f WHERE f."id" = value) ON CONFLICT ("id") DO NOTHING`, Date.now(), chunk);
        for (const r of this.rows(`SELECT value AS "id" FROM json_each(?) WHERE NOT ${wasDeleted("value")}`, chunk)) here.push(String(r.id));
      }
      this.touch(FILES_TABLE, true);
      return { written, ...(deleted.length ? { here } : {}) };
    });
  }

  /**
   * Bodies of `v.blob()` fields with the ids that the documents name (docs/design/blob-fields.md §7, "What an import does to the
   * rows"), before those documents. One whose row is alive stays as it is, which makes a repeated call harmless. One that waits for its
   * collection may have a delete under way, for its key: it gets the new bytes or the new key, and the old key a row of its own, for the
   * collector. So does one whose object is not in R2 any more. `objects`: what the bucket has under the keys; `maxAgeMs`: for how long it
   * may have had it; `lost`: the keys of `inR2` that it does not have.
   */
  bodies(rows: readonly ImportBody[], o: { objects: ReadonlyMap<string, { size: number; uploaded: number }>; maxAgeMs: number; lost?: ReadonlySet<string> }): ImportBodiesTurn {
    this.d.ensureMigrated();
    const shard = this.d.shard();
    if (!shard) throw new EmberError("StorageError", "import bodies: the shard name is unknown");
    const exec = (sql: string, ...p: SqlValue[]) => this.rows(sql, ...p);
    return this.d.driver.transaction(() => {
      for (const s of FILES_DDL) exec(s);
      makeBlobTables(exec);
      const now = Date.now();
      const out: ImportBodiesTurn = { written: 0, need: [], inR2: [] };
      for (const r of rows) {
        const bytes = r.bytes;
        const kept = r.size <= BLOB_KEEP_BYTES;
        if (!STORAGE_ID_RE.test(r.id) || !Number.isSafeInteger(r.size) || r.size < 0 || r.size > BLOB_MAX_BYTES || typeof r.text !== "boolean" || (r.table !== null && typeof r.table !== "string") || (bytes && (!kept || bytes.byteLength !== r.size))) {
          throw new EmberError("ValidationError", `Invalid v.blob() body ${JSON.stringify(r.id)} (needs a storage id, its size up to ${BLOB_MAX_BYTES}, text, table, and bytes of that size only up to ${BLOB_KEEP_BYTES})`);
        }
        const type = r.text ? TEXT_TYPE : BYTES_TYPE;
        const [was] = exec(`SELECT "size", "key", "content_type", "state", "zero_since", ${IS_BLOB} AS blob FROM ${q(FILES_TABLE)} WHERE "id" = ?`, r.id);
        if (was && !was.blob) throw new EmberError("ValidationError", `${JSON.stringify(r.id)} is the id of a file of this shard, not of a v.blob() body`);
        if (was && was.zero_since === null) {
          if (Number(was.size) !== r.size || was.content_type !== type) throw new EmberError("ImportConflict", `This shard has another body with the id ${r.id} (${Number(was.size)} bytes, the import's has ${r.size})`);
          if (was.state !== "stored") continue;
          if (!o.lost?.has(String(was.key))) {
            out.inR2.push({ id: r.id, key: String(was.key) });
            continue;
          }
        }
        let key = blobKey(shard, r.id);
        if (!kept) {
          const at = r.key === undefined ? undefined : o.objects.get(r.key);
          const of = r.key === undefined ? null : parseBlobKey(r.key);
          if (of && (!of.imported || of.shard !== shard || of.id !== r.id)) throw new EmberError("ValidationError", `${JSON.stringify(r.key)} is not the key of an upload of ${r.id} to ${shard}`);
          // An object that is about to be too old, or whose key a row has had, may be deleted before anybody reads it.
          if (!of || !at || at.size !== r.size || now - at.uploaded > o.maxAgeMs || exec(`SELECT 1 AS x FROM ${q(FILES_TABLE)} WHERE "key" = ? LIMIT 1`, r.key!).length) {
            out.need.push(r.id);
            continue;
          }
          key = r.key!;
        } else if (!bytes) {
          out.need.push(r.id);
          continue;
        }
        const state = kept ? "local" : "stored";
        if (was) {
          for (const t of [BLOBS_NEW, BLOBS_KEPT]) exec(`DELETE FROM ${q(t)} WHERE "id" = ?`, r.id);
          exec(
            `UPDATE ${q(FILES_TABLE)} SET "size" = ?, "content_type" = ?, "state" = ?, "key" = ?, "updated_at" = ?, "zero_since" = NULL WHERE "id" = ?`,
            r.size, type, state, key, now, r.id,
          );
          // (A body that stays in the shard never had an object.)
          if (Number(was.size) > BLOB_KEEP_BYTES) this.blobRow({ id: newStorageId(now).replace(`${STORAGE_ID_PREFIX}_`, OLD_BODY), size: Number(was.size), type: String(was.content_type), state: "stored", key: String(was.key), table: null, createdAt: now, zeroSince: now });
        } else {
          this.blobRow({ id: r.id, size: r.size, type, state, key, table: r.table, createdAt: Math.floor(Number.isFinite(r.createdAt) ? r.createdAt : now), zeroSince: null });
        }
        if (bytes) exec(`INSERT INTO ${q(BLOBS_KEPT)} ("id", "bytes") VALUES (?, ?)`, r.id, bytes);
        out.written++;
      }
      if (out.written) this.touch(FILES_TABLE, true);
      return out;
    });
  }

  private blobRow(r: { id: string; size: number; type: string; state: string; key: string; table: string | null; createdAt: number; zeroSince: number | null }): void {
    this.d.driver.exec(
      `INSERT INTO ${q(FILES_TABLE)} ("id", "size", "content_type", "refcount", "state", "key", "token", "created_at", "updated_at", "zero_since", ${q(TABLE_COLUMN)}) VALUES (?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?)`,
      r.id, r.size, r.type, r.state, r.key, randomToken(), r.createdAt, Date.now(), r.zeroSince, r.table,
    );
  }

  /**
   * Whether the schema has a `v.blob()` field, or the shard has, or had, a body: whoever exports or imports it must know of bodies, or
   * leaves them out without a word.
   */
  hasBlobs(): boolean {
    return Object.values(this.d.manifest.tables).some((t) => shapeHasBlobs(t.document)) || this.hadBlobs();
  }
  /** (The tables are made with the first body, and never dropped.) */
  private hadBlobs(): boolean {
    return this.rows(`SELECT 1 AS x FROM "sqlite_master" WHERE "type" = 'table' AND "name" = '${BLOBS_KEPT}'`).length > 0;
  }

  /**
   * After the batches: re-stages the aggregates and external indexes of the tables written since the last call (the
   * backfill refills them) and, when documents with files or `_files` rows changed, recounts every refcount.
   */
  finish(): ImportFinishResult {
    this.d.ensureMigrated();
    const touched = this.touched();
    const out = this.d.driver.transaction(() => {
      const staged: ImportFinishResult["staged"] = [];
      const exec = (sql: string, ...p: SqlValue[]) => this.rows(sql, ...p);
      const open = openImport(exec);
      let files = touched.has(FILES_TABLE) || open !== null || wasMissing(exec);
      for (const table of touched) {
        const t = this.d.manifest.tables[table];
        if (!t) continue;
        if (shapeHasRefs(t.document)) files = true;
        const layout = tableLayout(table, t);
        const aggs = new Set(aggregatesOf(t).map((a) => a.name));
        for (const { index, objects } of ownedObjects(table, t, this.d.kinds, layout, CLASSIC_STORAGE)) {
          const external = isExternalKind(this.d.kinds.get(index.kind));
          if (!(index.kind === AGGREGATE_KIND && aggs.has(index.name)) && !external) continue;
          restageIndex(this.d.driver, table, index.name, index.kind, objects);
          staged.push({ table, index: index.name });
        }
      }
      let missingFiles: MissingFiles | undefined;
      const refcounts = files ? recountFiles(this.d.driver, this.d.manifest, { ...this.gone(open), missing: (f) => (missingFiles = f) }) : null;
      // The next call counts again, and says it again if nothing came.
      finished(exec, missingFiles !== undefined);
      const moved = touched.size ? countMoved(this.d.driver, (name) => (Object.hasOwn(this.d.manifest.tables, name) ? this.storage(name) : undefined), this.d.archived) : 0;
      return { staged, refcounts, ...(missingFiles ? { missingFiles } : {}), ...(moved ? { moved } : {}) };
    });
    this.d.refresh();
    return out;
  }

  /** For `recountFiles`: which bodies are gone. An older runtime that counted here deleted none, however long ago it was. */
  private gone(open: OpenImport | null): { gone?: number } {
    return open?.older ? {} : { gone: goneUpTo((s, ...p) => this.rows(s, ...p), Date.now(), this.d.blobGraceMs) };
  }

  /**
   * The import that is open and whose last call was `IMPORT_IDLE_MS` ago, for `settle`; null: none. It writes down that the count begins, and
   * the caller saves that before it goes on. `counting` in the answer: the count before did not end, as when the platform kills it.
   */
  stopped(now: number): OpenImport | null {
    const exec = (sql: string, ...p: SqlValue[]) => this.rows(sql, ...p);
    const open = openImport(exec);
    const at = open && settlesAt(open);
    if (!open || at === null || at > now) return null;
    this.d.driver.transaction(() => importCounting(exec, open));
    return open;
  }

  /** `settle` threw: again in an hour. */
  settleLater(now: number): void {
    this.d.driver.transaction(() => importWrote((sql, ...p) => this.rows(sql, ...p), now));
  }

  /**
   * Ends an import that nobody finished: the files are counted, so what no document names may go again. The rest of `finish()` stays to be
   * done, and a later call opens the import again. `tooLarge`: more than `maxRows` documents and files, which one turn may not get through, or
   * (`killed`) one did not; it is not tried again before the next call. null: it has ended meanwhile.
   */
  settle({ maxRows = RECOUNT_MAX_ROWS, killed = false }: { maxRows?: number; killed?: boolean } = {}): { tooLarge: boolean; missing: MissingFiles | null } | null {
    const exec = (sql: string, ...p: SqlValue[]) => this.rows(sql, ...p);
    return this.d.driver.transaction(() => {
      const open = openImport(exec);
      if (!open) return null;
      const tooLarge = killed || !countable(this.d.driver, this.d.manifest, maxRows);
      let missing: MissingFiles | null = null;
      if (tooLarge) importTooLarge(exec, open);
      else recountFiles(this.d.driver, this.d.manifest, { ...this.gone(open), missing: (f) => (missing = f) });
      return { tooLarge, missing };
    });
  }

  /** When the shard ends the open import by itself (`settlesAt`); null: there is none, or it is too large for that. */
  get settles(): number | null {
    const open = openImport((sql, ...p) => this.rows(sql, ...p));
    return open && settlesAt(open);
  }

  /**
   * One page of the rows of a table by `_rowid`, after `after`. The first page (0) has the row at 0 too, of time 0 in compact storage, and
   * then more than that one: `next` is never 0.
   */
  private pageOf(table: string, after: number, limit: number): { rs: SqlRow[]; next: number | null } {
    const n = after === 0 ? Math.max(2, limit) : limit;
    const rs = this.rows(`SELECT * FROM ${q(table)} WHERE "_rowid" ${after === 0 ? ">=" : ">"} ? ORDER BY "_rowid" LIMIT ?`, after, n);
    return { rs, next: rs.length === n ? Number(rs[rs.length - 1]!._rowid) : null };
  }

  /**
   * One page (by `_rowid`) of the order-independent hash of `table`'s documents, with the times that they came with (`movedTimes`);
   * `_storage`: the `_files` rows.
   */
  hash(table: string, after: number, limit = 1000): ImportHashPage {
    this.d.ensureMigrated();
    const h = new DocSetHash();
    const n = Math.max(1, Math.min(5000, Math.floor(limit)));
    if (table === "_storage") {
      for (const s of FILES_DDL) this.d.driver.exec(s);
      const rs = this.rows(`SELECT "rowid" AS r, "id", "sha256", "size", "content_type" FROM ${q(FILES_TABLE)} WHERE "rowid" > ? AND "state" = 'ready' AND NOT ${LET_GO} ORDER BY "rowid" LIMIT ?`, after, n);
      for (const r of rs) h.add(storageDigestDoc({ id: String(r.id), sha256: (r.sha256 as string | null) ?? null, size: r.size === null ? null : Number(r.size), contentType: (r.content_type as string | null) ?? null }));
      return { count: h.count, sum: h.sum, next: rs.length === n ? Number(rs[rs.length - 1]!.r) : null };
    }
    const t = this.appTable(table);
    const layout = tableLayout(table, t);
    const { rs, next } = this.pageOf(table, after, n);
    const came = movedTimes(this.d.driver, table, new Map(rs.map((r) => [String(r._id), Number(r._creationTime)])));
    for (const r of rs) {
      const doc = decodeRow(layout, r);
      const time = came.get(doc._id);
      h.add(time === undefined ? doc : { ...doc, _creationTime: time });
    }
    return { count: h.count, sum: h.sum, next };
  }

  /**
   * `hash` of several tables, one after another, for `limit` documents in all (one more where a table begins, `pageOf`): a small shard answers for all of them at once. `after`: the
   * `next` of the page before, null for the first one.
   */
  hashes(tables: readonly string[], after: string | null, limit = 1000): ImportHashesPage {
    const [, name, rowid] = after === null ? [] : (/^(.+):(\d+)$/.exec(after) ?? []);
    let i = after === null ? 0 : tables.indexOf(name ?? "");
    if (!tables.length || i < 0) throw new EmberError("ValidationError", tables.length ? `import hash: ${JSON.stringify(after)} is not a place in ${tables.join(", ")}` : "import hash: no tables");
    if (new Set(tables).size < tables.length) throw new EmberError("ValidationError", "import hash: a table is there twice");
    let [at, left] = [Number(rowid ?? 0), Math.max(1, Math.min(5000, Math.floor(limit)))];
    const out: ImportHashesPage = { tables: [], next: null };
    for (; i < tables.length; i++, at = 0) {
      const table = tables[i]!;
      if (left <= 0) return { ...out, next: `${table}:${at}` };
      const { count, sum, next } = this.hash(table, at, left);
      out.tables.push({ table, count, sum });
      left -= count;
      if (next !== null) return { ...out, next: `${table}:${next}` };
    }
    return out;
  }

  /** What `ember export` needs to know about the shard: the foreign-id map, pinned tables, row counts. */
  describe(): ImportMeta {
    this.d.ensureMigrated();
    for (const s of FILES_DDL) this.d.driver.exec(s);
    const have = new Set(this.rows(`SELECT name FROM sqlite_master WHERE type = 'table'`).map((r) => String(r.name)));
    const all = Object.entries(this.d.manifest.tables);
    const tables = all
      .filter(([name, t]) => !name.includes("$") && !t.projection && !this.isCopy(t) && have.has(name))
      .map(([name]) => name)
      .sort()
      .map((name) => ({ name, rows: Number(this.rows(`SELECT count(*) AS n FROM ${q(name)}`)[0]!.n) }));
    const files = Number(this.rows(`SELECT count(*) AS n FROM ${q(FILES_TABLE)} WHERE "state" = 'ready' AND NOT ${LET_GO}`)[0]!.n);
    /** Those of `of` that have rows, by name. */
    const left = (of: (t: TableManifest) => boolean) => all.filter(([name, t]) => of(t) && !name.includes("$") && have.has(name) && this.rows(`SELECT 1 AS x FROM ${q(name)} LIMIT 1`).length).map(([name]) => name);
    const projections = left((t) => t.projection !== undefined);
    const copies = left((t) => this.isCopy(t));
    const blobs = Number(this.rows(`SELECT count(*) AS n FROM ${q(FILES_TABLE)} WHERE ${IS_BLOB} AND "zero_since" IS NULL`)[0]!.n);
    return { foreignIds: parseForeignIds(this.meta(FOREIGN_IDS_META)) ?? null, classicTables: [...classicTables(this.d.driver)].sort(), tables, files, ...(blobs ? { blobs } : {}), ...(projections.length ? { projections } : {}), ...(copies.length ? { copies: copies.sort() } : {}) };
  }

  /**
   * One page (by `_rowid`) of `table`'s documents as stored (`ember export`); `_storage`: the ready `_files` rows as
   * `{ id, sha256, size, contentType, createdAt, collect? }` (the shape `files()` takes back). `_blobs`: the bodies of `v.blob()` fields
   * (`ImportBody`), with their bytes when they are small: those with a reference, or the ones of `ids` that have a row, in one page. A document
   * that was read earlier may name one that has lost its last document since.
   */
  page(table: string, after: number, limit = 500, ids?: readonly string[]): ImportExportPage {
    this.d.ensureMigrated();
    const n = Math.max(1, Math.min(2000, Math.floor(limit)));
    if (table === "_storage") {
      for (const s of FILES_DDL) this.d.driver.exec(s);
      const rs = this.rows(
        `SELECT f."rowid" AS r, f."id", f."sha256", f."size", f."content_type", f."created_at", c."until_named" AS once FROM ${q(FILES_TABLE)} AS f LEFT JOIN "_files_collect" AS c ON c."id" = f."id" WHERE f."rowid" > ? AND f."state" = 'ready' AND NOT ${wasDeleted(`f."id"`)} ORDER BY f."rowid" LIMIT ?`,
        after, n,
      );
      const docs = rs.map((r) => ({ id: String(r.id), sha256: (r.sha256 as string | null) ?? null, size: r.size === null ? null : Number(r.size), contentType: (r.content_type as string | null) ?? null, createdAt: Number(r.created_at), ...(r.once !== null && Number(r.once) === 0 ? { collect: "unused" } : {}) }));
      return { docs, next: rs.length === n ? Number(rs[rs.length - 1]!.r) : null };
    }
    if (table === "_blobs") {
      // (Deleted since the document was read.)
      const deleted = ids && this.deletedOf(ids);
      if (!this.hadBlobs()) return { docs: [], next: null, ...deleted };
      if (ids && ids.length > BLOB_PAGE_ROWS) throw new EmberError("ValidationError", `at most ${BLOB_PAGE_ROWS} ids of bodies in one call`);
      const rs = this.rows(
        `SELECT f."rowid" AS r, f."id", f."size", f."content_type", f."created_at", f.${q(TABLE_COLUMN)} AS tbl, k."bytes" FROM ${q(FILES_TABLE)} f LEFT JOIN ${q(BLOBS_KEPT)} k ON k."id" = f."id" ` +
          `WHERE f."rowid" > ? AND ${IS_BLOB} AND ${ids ? `f."id" IN (SELECT "value" FROM json_each(?))` : `f."zero_since" IS NULL AND ? IS NULL`} AND substr(f."id", 1, ${STORAGE_ID_PREFIX.length}) = '${STORAGE_ID_PREFIX}' ORDER BY f."rowid" LIMIT ?`,
        after, ids ? JSON.stringify(ids) : null, ids ? BLOB_PAGE_ROWS : Math.min(n, BLOB_PAGE_ROWS),
      );
      const docs = rs.map((r): ImportBody => ({
        id: String(r.id), size: Number(r.size), text: r.content_type === TEXT_TYPE, table: (r.tbl as string | null) ?? null, createdAt: Number(r.created_at),
        ...(r.bytes === null ? {} : { bytes: r.bytes instanceof Uint8Array ? r.bytes : new Uint8Array(r.bytes as unknown as ArrayBuffer) }),
      }));
      return { docs, next: !ids && rs.length === Math.min(n, BLOB_PAGE_ROWS) ? Number(rs[rs.length - 1]!.r) : null, ...deleted };
    }
    const t = this.appTable(table);
    const layout = tableLayout(table, t);
    const { rs, next } = this.pageOf(table, after, n);
    const docs = rs.map((r) => decodeRow(layout, r));
    return { docs, ...this.namedBy(docs.flatMap(refsOf(layout.document))), next };
  }
  /** Documents of the archive, as `page` gives those of a table. */
  archivePage(lines: readonly ColdLine[]): ImportColdPage {
    this.d.ensureMigrated();
    const known = new Map<string, { refs: (doc: Record<string, unknown>) => string[]; fields: ReadonlySet<string>; gone: Map<string, number> } | null>();
    const docs: ColdLine[] = [];
    const refs: string[] = [];
    for (const { table, doc } of lines) {
      let t = known.get(table);
      if (t === undefined) {
        const m = Object.hasOwn(this.d.manifest.tables, table) ? this.appTable(table) : null;
        const fields = m && (m.e2ee ? storedDocument(m.document, m.e2ee) : m.document).fields;
        known.set(table, (t = m && { refs: refsOf(tableLayout(table, m).document), fields: new Set(["_id", "_creationTime", ...Object.keys(fields!)]), gone: new Map() }));
      }
      if (!t) continue;
      const { fields, gone } = t;
      const kept = Object.entries(doc).filter(([k]) => fields.has(k) || void gone.set(k, (gone.get(k) ?? 0) + 1));
      docs.push({ table, doc: kept.length === Object.keys(doc).length ? doc : (Object.fromEntries(kept) as ColdLine["doc"]) });
      for (const id of t.refs(doc)) refs.push(id);
    }
    const without = [...known].filter(([, t]) => !t).map(([table]) => table);
    const withoutFields = [...known].flatMap(([table, t]) => [...(t?.gone ?? [])].map(([field, documents]) => ({ table, field, documents })));
    return { docs, ...this.namedBy(refs), ...(without.length ? { without } : {}), ...(withoutFields.length ? { withoutFields } : {}) };
  }
  /** Documents of the archive with the times that they were imported with, as `hash` takes them. */
  asTheyCame(lines: readonly ColdLine[]): ColdLine[] {
    const stored = new Map<string, Map<string, number>>();
    for (const { table, doc } of lines) stored.set(table, (stored.get(table) ?? new Map()).set(doc._id, doc._creationTime));
    const came = new Map([...stored].map(([table, times]) => [table, movedTimes(this.d.driver, table, times)]));
    return lines.map((l) => {
      const time = came.get(l.table)!.get(l.doc._id);
      return time === undefined ? l : { table: l.table, doc: { ...l.doc, _creationTime: time } };
    });
  }

  // ---------------------------------------------------------------------------------------------- internals

  /** `refs` and `deleted` of a page whose documents name these. */
  private namedBy(ids: readonly string[]): { refs: string[]; deleted?: string[] } {
    const refs = [...new Set(ids)];
    const { deleted } = this.deletedOf(refs);
    const gone = new Set(deleted);
    return { refs: refs.filter((id) => !gone.has(id)), ...(deleted ? { deleted } : {}) };
  }

  /** Which of `ids` the app deleted while documents named them. */
  private deletedOf(ids: readonly string[]): { deleted?: string[] } {
    for (const s of ids.length ? FILES_DDL : []) this.d.driver.exec(s);
    const deleted = [...jsonChunks(ids.map((id) => JSON.stringify(id)))].flatMap((chunk) => this.rows(`SELECT value AS "id" FROM json_each(?) WHERE ${wasDeleted("value")}`, chunk).map((r) => String(r.id)));
    return deleted.length ? { deleted } : {};
  }

  /** The rows of these documents, by id. `columns` besides `_id`. */
  private found(table: string, storage: TableStorage, ids: readonly string[], columns = `"_rowid"`): Map<string, SqlRow> {
    return selectByIds((sql, ...p) => this.rows(sql, ...p), table, storage, ids, columns === "*" ? columns : `"_id", ${columns}`);
  }

  /** The documents of `table` with these ids, as stored (`decodeRow`, as a snapshot reads them). */
  private docsById(table: string, layout: Layout, storage: TableStorage, ids: string[]): Map<string, Doc> {
    return new Map([...this.found(table, storage, ids, "*")].map(([id, r]) => [id, decodeRow(layout, r) as Doc]));
  }

  /** The tables written since the last `finish`. */
  touched(): Set<string> {
    return touchedTables((sql, ...p) => this.rows(sql, ...p));
  }

  /** `refs`: what was written may name files or bodies, or is one: from here on the counts are not what the documents say. */
  private touch(table: string, refs: boolean): void {
    const exec = (sql: string, ...p: SqlValue[]) => this.rows(sql, ...p);
    touchTable(exec, table);
    if (refs) importWrote(exec, Date.now());
  }

  /**
   * Upserts documents into a table for imported ones (fine.ts), sorted by time. One that is there with the time it came with keeps its row,
   * so a batch that is sent again writes the same rows; with another time it is deleted, and written at its new place.
   */
  private place(table: string, layout: Layout, storage: TableStorage, keys: readonly StoredKey[], given: Doc[]): void {
    // (Of two with one id the last one counts.)
    const docs = [...new Map(given.map((d) => [d._id, d])).values()].sort((a, b) => a._creationTime - b._creationTime || (a._id < b._id ? -1 : 1));
    const ids = docs.map((d) => d._id);
    const had = this.found(table, storage, ids, `"_rowid", "_creationTime"`);
    const came = movedTimes(this.d.driver, table, new Map([...had].map(([id, r]) => [id, Number(r._creationTime)])));
    const at = new Map<string, number>();
    const old: number[] = [];
    const fresh = docs.filter((d) => {
      const row = had.get(d._id);
      if (!row) return true;
      if ((came.get(d._id) ?? Number(row._creationTime)) === d._creationTime) return at.set(d._id, Number(row._rowid)), false;
      return old.push(Number(row._rowid)) > 0;
    });
    for (const chunk of jsonChunks(old.map(String))) this.d.driver.exec(`DELETE FROM ${q(table)} WHERE "_rowid" IN (SELECT value FROM json_each(?))`, chunk);
    // (Places are free again.)
    if (old.length) this.runs.delete(table);
    if (fresh.length) {
      this.d.driver.ifRolledBack?.(() => this.runs.clear());
      for (const [id, rowid] of placesFor(this.d.driver, table, storage, fresh, this.runs)) at.set(id, rowid);
      // (An entry may be left of a document that the app deleted.)
      forgetMoved(this.d.driver, table, fresh.map((d) => d._id));
      rememberMoved(this.d.driver, table, new Map(fresh.map((d) => [d._id, { time: d._creationTime, at: timeOf(storage, at.get(d._id)!) }] as const).filter(([, x]) => x.at !== x.time)));
    }
    this.upsert(table, layout, keys, docs, { storage, at });
    this.d.wrote(table);
  }

  /** Bulk upsert through `json_each(?)` (one bound JSON array per statement), exact for floats (checked back). `to`: where each document goes in compact storage. */
  private upsert(table: string, layout: Layout, keys: readonly StoredKey[], docs: Doc[], to?: { storage: TableStorage; at: ReadonlyMap<string, number> }): void {
    // The place and what follows from it, or the time (classic storage gives the row a place itself).
    const first = to ? ["_rowid", "_id", "_legacy"] : ["_id", "_creationTime"];
    const cols = [...first, ...layout.columns.map((c) => c.field), "_json", ...keys.map((k) => k.column)];
    const blob = new Set([...layout.columns.filter((c) => c.spec.sqlType === "BLOB").map((c) => c.field), ...keys.map((k) => k.column)]);
    const real = [...(to ? [] : ["_creationTime"]), ...layout.columns.filter((c) => c.spec.sqlType === "REAL").map((c) => c.field)];
    const encoded = docs.map((doc) => {
      const f = encodeFields(layout, doc);
      const at = to?.at.get(doc._id);
      const own: SqlValue[] = to ? [at!, doc._id, rowidOfId(to.storage, doc._id) === at ? null : 1] : [doc._id, doc._creationTime + 0];
      const values: SqlValue[] = cols.map((c, i) => (i < own.length ? own[i]! : c in f ? f[c]! : null));
      // `k.fields` carries the tiebreakers (always present): sparse means "a declared field is absent", as in the engine.
      keys.forEach((k, i) => (values[cols.length - keys.length + i] = storedKeyOf(k, doc)));
      // Non-finite numbers and -0 never reach a column (they escape to `_json`), so every value has a JSON form.
      return { values, json: JSON.stringify(values.map((x) => (x instanceof Uint8Array ? hex(x) : x))) };
    });
    const select = cols.map((c, i) => (blob.has(c) ? `unhex(json_extract(value, '$[${i}]'))` : `json_extract(value, '$[${i}]')`));
    const set = cols.filter((c) => !first.includes(c) || c === "_creationTime").map((c) => `${q(c)} = excluded.${q(c)}`).join(", ");
    // (The time by the place, a whole number: SQLite need not read a float from text.)
    if (to) cols.push("_creationTime"), select.push(timeSql(to.storage, `json_extract(value, '$[0]')`));
    const bulk = `INSERT INTO ${q(table)} (${cols.map(q).join(", ")}) SELECT ${select.join(", ")} FROM json_each(?) WHERE true ON CONFLICT (${q(first[0]!)}) DO UPDATE SET ${set}`;
    for (const chunk of jsonChunks(encoded.map((e) => e.json))) this.d.driver.exec(bulk, chunk);
    if (!real.length) return;
    // Floats: SQLite parses the JSON text itself; a value that did not round-trip bit for bit is rewritten bound.
    const byKey = new Map(encoded.map((e) => [e.values[0], e.values]));
    for (const chunk of jsonChunks([...byKey.keys()].map((x) => JSON.stringify(x)))) {
      const got = this.rows(`SELECT "_rowid", "_id", ${real.map(q).join(", ")} FROM ${q(table)} WHERE ${q(first[0]!)} IN (SELECT value FROM json_each(?))`, chunk);
      for (const g of got) {
        const values = byKey.get(to ? Number(g._rowid) : String(g._id))!;
        const fix: Array<[string, SqlValue]> = [];
        for (const c of real) {
          const want = values[cols.indexOf(c)]!;
          if (want !== null && !Object.is(g[c], want)) fix.push([c, want]);
        }
        if (fix.length) this.d.driver.exec(`UPDATE ${q(table)} SET ${fix.map(([c]) => `${q(c)} = ?`).join(", ")} WHERE "_rowid" = ?`, ...fix.map(([, x]) => x), Number(g._rowid));
      }
    }
  }
}
