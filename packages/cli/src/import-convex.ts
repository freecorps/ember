// `ember import convex <snapshot.zip>` and `ember import verify convex <snapshot.zip>` (PLAN §22 L4, contracts.md
// "Importing from Convex"). The snapshot ZIP is streamed (never loaded whole): one JSON Lines entry per table
// (`<table>/documents.jsonl`), `_tables/documents.jsonl` (table numbers), `_storage/documents.jsonl` plus one entry
// per stored file (`_storage/<id>`). Every document goes through the same pipeline on every run: Convex JSON →
// Ember values (by the table's schema), `transform`, routing (`route`, or the parent's shard for `via` tables). The
// import works in stages (docs/design/import-at-scale.md): one pass writes every document that is still to be sent to
// local files by shard (import-plan.ts), before the first request; then full batches go to many shards at once
// (import-load.ts, admin endpoints `import/*`), each logged before and after (import-log.ts); then the files, and a
// `finish` for each shard. A later run goes on from what the log says, or makes another plan of what is left
// (import-state.ts). Where each document was sent is recorded too (import-record.ts): a run whose `route` gives one
// another shard stops, and one with `--fresh` names the copies that stay behind. Verify recomputes the same documents and
// compares counts and an order-independent hash per table and shard with what each shard holds.

import { createHash, hash, randomBytes } from "node:crypto";
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, statfsSync, statSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { base64ToBytes, decodeJson, encodeJson, encodeJsonStable, validate, type ObjectShape, type Shape } from "@freecorps/ember-values";
import {
  LOAD_MAX_DOCS,
  checkImportDoc,
  collectFiles,
  convexTableNumber,
  DEFAULT_LIMITS,
  DocSetHash,
  isImportConfig,
  parseId,
  REPLICATED_SOURCE,
  shapeHasBlobs,
  storageDigestDoc,
  storedDocument,
  writeShapeOf,
  type ForeignIds,
  type ImportFilesResult,
  type ImportBatchResult,
  type ImportFinishResult,
  type ColdMark,
  type ImportHashesPage,
  type ImportHashPage,
  type ImportLoadAnswer,
  type ImportLoadTable,
  type ImportConfig,
  type ImportDoc,
  type SchemaManifest,
} from "@freecorps/ember-server";
import { loadProjectCode } from "./build.ts";
import type { Project } from "./config.ts";
import { SentRecord, type Place } from "./import-record.ts";
import { onlyRun, syncFolder } from "./import-files.ts";
import { loadParts, Window, type LoadRequest } from "./import-load.ts";
import { Routes } from "./import-routes.ts";
import { fileShards, filesDigest, importFiles, sendsFiles, storageTargets, unlistedByShard, unlistedText } from "./import-storage.ts";
import { hasSent, isMine, oneDivision, PlanDigest, type Partition } from "./import-partition.ts";
import { endPlan, hashFile, partsFor, PlanWriter, readPlan, readRefs, writeRefs, syncFile } from "./import-plan.ts";
import { CANNOT_TELL, importPaths, LivePlan, openImport, saveState, settle, type ImportPaths, type ImportState, type Known, type Left, type Opened, type PassTable, type Places, type PlanMeta, swapInvalid } from "./import-state.ts";
import { sendBodies, takeBodies, type OutBody } from "./import-bodies.ts";
import { apiUrl, checkCredentialUrl } from "./secure-url.ts";
import { ZipReader, type ZipEntry } from "./zip.ts";
import { directFetch } from "./direct-fetch.ts";

export const SHARD_RE = /^[A-Za-z][A-Za-z0-9_]{0,63}:[^\s]{1,190}$/;
/** Bytes of bodies held in memory for one shard's batch. */
const BODY_BUFFER = 16 * 1024 * 1024;
const TABLE_RE = /^([A-Za-z][A-Za-z0-9_]*)\/documents\.jsonl$/;

export interface ImportTarget {
  url: string;
  adminToken: string;
  fetch?: typeof fetch;
  /** The shards that it names exist, whatever the runtime's catalog says (`apiUrl`): for an export. */
  unlisted?: boolean;
}

export interface ConvexImportOptions {
  project: Project;
  zip: string;
  /** The deployment (or `ember dev`); not needed with `dryRun`. */
  target?: ImportTarget;
  dryRun?: boolean;
  /** One invalid document fails its batch, and the import stops. */
  strict?: boolean;
  /** Only these tables are uploaded (others are still read when a `via` child needs their routes). */
  only?: string[];
  /** Send every document again. A copy of one in a shard that `route` no longer names stays there, and is named (`movedFile`). */
  fresh?: boolean;
  log?: (line: string) => void;
  /** Documents / encoded bytes per batch (defaults 500 / 1.5 MB). */
  batchDocs?: number;
  batchBytes?: number;
  /** Requests under way at once, one for each shard (default 64). */
  concurrency?: number;
  /** Makes the plan, and sends no document. The run after it, with `digest`, loads it. */
  plan?: boolean;
  /** What `ConvexImportReport.digest` of `plan` was: a run whose own plan has another one sends nothing. */
  digest?: string;
  /** This machine loads one of `n` parts of the shards. Each needs `digest`, so that they all have one plan. */
  partition?: Partition;
  /** How long a request is repeated that gets no answer, a 429 or a 5xx (default 5 minutes). */
  patienceMs?: number;
  /** Tests: stop (as a crash would) after this many batches. */
  stopAfterBatches?: number;
  /** Tests: how large a part of the plan is meant to be, and how much of one is sorted at once. */
  partBytes?: number;
  sortBytes?: number;
  /** Tests: the bytes of a shard that get a warning. */
  largeShard?: number;
}

export type TableReport = {
  read: number;
  imported: number;
  invalid: number;
  /** `route` returned null (or `transform` did). */
  skipped: number;
  /** `via` child whose parent was skipped or missing. */
  orphans: number;
  /** With `partition`: those that go to a shard of another machine. `shards` has this one's. */
  elsewhere?: number;
  shards: Record<string, number>;
};

export interface ConvexImportReport {
  dryRun: boolean;
  tables: Record<string, TableReport>;
  files: { entries: number; imported: number; skipped: number; missingBytes: number; shaMismatch: number; uploads: number; /** That only shards of other machines get. */ elsewhere?: number };
  /** Which document goes to which shard, in a few characters (null: a dry run). It says nothing of what is in them. */
  digest: string | null;
  /** The plan was made, and nothing of it sent (`plan`): the documents that it has. */
  planned?: number;
  /** Schema check and snapshot notes (printed before the upload starts). */
  warnings: string[];
  /** First invalid documents (all of them in `invalidFile`). */
  invalid: Array<{ table: string; id: string | null; shard: string | null; message: string }>;
  shards: string[];
  foreignIds: ForeignIds;
  stateFile: string | null;
  invalidFile: string | null;
  /** After a `--fresh` with another `route`: the documents that earlier runs sent to shards that it no longer names for them. */
  movedFile?: string;
  /** Shards whose documents name files or bodies that they do not have: the same command sends those again. */
  missing?: string[];
  /** Documents of these shards whose `_creationTime` another one had: they are a few steps of 0.24 µs later (`movedText`). */
  moved?: number;
  /** The run stopped before the end (`stopAfterBatches`): run again to resume. */
  interrupted?: true;
}

// ------------------------------------------------------------------------------------------------ Convex values

/**
 * A value of Convex's JSON export as the Ember value `shape` wants: Int64 comes as a base-10 string, Bytes as base64,
 * non-finite floats as strings. Values that do not fit are returned as they are (validation reports them).
 */
export function fromConvexJson(shape: Shape | undefined, x: unknown): unknown {
  if (!shape || x === null || x === undefined) return x;
  switch (shape.kind) {
    case "int64":
      if (typeof x === "string" && /^-?[0-9]+$/.test(x)) return BigInt(x);
      if (typeof x === "number" && Number.isSafeInteger(x)) return BigInt(x);
      return x;
    case "number":
      if (x === "NaN") return Number.NaN;
      if (x === "Infinity" || x === "inf") return Number.POSITIVE_INFINITY;
      if (x === "-Infinity" || x === "-inf") return Number.NEGATIVE_INFINITY;
      return x;
    case "bytes":
      if (typeof x === "string") {
        try {
          return base64ToBytes(x);
        } catch {
          return x;
        }
      }
      return x;
    case "literal": {
      const lit = (shape as { value?: unknown }).value;
      return typeof lit === "object" && lit && "$int64" in lit && typeof x === "string" && /^-?[0-9]+$/.test(x) ? BigInt(x) : x;
    }
    case "object": {
      if (typeof x !== "object" || Array.isArray(x)) return x;
      const out: Record<string, unknown> = {};
      for (const [k, v] of Object.entries(x as Record<string, unknown>)) out[k] = fromConvexJson(shape.fields[k]?.shape, v);
      return out;
    }
    case "record": {
      if (typeof x !== "object" || Array.isArray(x)) return x;
      return Object.fromEntries(Object.entries(x as Record<string, unknown>).map(([k, v]) => [k, fromConvexJson(shape.value, v)]));
    }
    case "array":
      return Array.isArray(x) ? x.map((v) => fromConvexJson(shape.item, v)) : x;
    case "union": {
      // The first member the converted value validates against.
      for (const m of shape.members) {
        const y = fromConvexJson(m, x);
        if (validate(m, y).ok) return y;
      }
      return x;
    }
    default:
      return x;
  }
}

/** A storage entry's SHA-256 as lowercase hex (the export has hex or base64), or null. */
export function normalizeSha256(x: unknown): string | null {
  if (typeof x !== "string") return null;
  if (/^[0-9a-fA-F]{64}$/.test(x)) return x.toLowerCase();
  try {
    const b = base64ToBytes(x.replace(/-/g, "+").replace(/_/g, "/"));
    return b.length === 32 ? Buffer.from(b).toString("hex") : null;
  } catch {
    return null;
  }
}

// ------------------------------------------------------------------------------------------------ snapshot

export interface ConvexSnapshot {
  zip: ZipReader;
  /** Table → its `documents.jsonl`. */
  tables: Map<string, ZipEntry>;
  /** Table → table number (from `_tables`, else from the first document's id). */
  numbers: Map<string, number>;
  storage: ZipEntry | undefined;
  /** Storage id → its bytes' entry. */
  blobs: Map<string, ZipEntry>;
  /** Table → first line of its `generated_schema.jsonl` (Convex's inferred shape), when present. */
  inferred: Map<string, string>;
  notes: string[];
}

export async function openConvexSnapshot(path: string): Promise<ConvexSnapshot> {
  const zip = await ZipReader.open(path);
  const tables = new Map<string, ZipEntry>();
  const blobs = new Map<string, ZipEntry>();
  const inferred = new Map<string, string>();
  const notes: string[] = [];
  const ignored = new Set<string>();
  let storage: ZipEntry | undefined;
  let tablesEntry: ZipEntry | undefined;
  for (const e of zip.entries) {
    if (e.name.endsWith("/")) continue;
    const m = TABLE_RE.exec(e.name);
    if (m) tables.set(m[1]!, e);
    else if (e.name === "_tables/documents.jsonl") tablesEntry = e;
    else if (e.name === "_storage/documents.jsonl") storage = e;
    else if (e.name.startsWith("_storage/")) blobs.set(e.name.slice("_storage/".length).split(".")[0]!, e);
    else if (/^[A-Za-z][A-Za-z0-9_]*\/generated_schema\.jsonl$/.test(e.name)) {
      for await (const line of zip.lines(e)) {
        inferred.set(e.name.split("/")[0]!, line);
        break;
      }
    } else ignored.add(e.name.split("/")[0]!);
  }
  if (ignored.has("_components")) notes.push("components (`_components/`) are not imported: install the matching Ember components and move their data with their own tools");
  for (const d of [...ignored].filter((x) => x !== "_components").sort()) notes.push(`${d}/ is not imported`);
  const numbers = new Map<string, number>();
  if (tablesEntry) {
    for await (const line of zip.lines(tablesEntry)) {
      const r = JSON.parse(line) as Record<string, unknown>;
      const name = r.name ?? r.tableName;
      const n = r.id ?? r.number ?? r.tableNumber;
      if (typeof name === "string" && typeof n === "number") numbers.set(name, n);
    }
  }
  // The first id of each table says its number too: fills a missing `_tables` and cross-checks it.
  for (const [name, e] of tables) {
    for await (const line of zip.lines(e)) {
      const n = convexTableNumber((JSON.parse(line) as { _id?: unknown })._id);
      if (n !== undefined) {
        if (numbers.has(name) && numbers.get(name) !== n) notes.push(`${name}: _tables says table number ${numbers.get(name)}, its ids say ${n} (using the ids)`);
        numbers.set(name, n);
      }
      break;
    }
  }
  if (storage && !blobs.size) notes.push("_storage/documents.jsonl has no file bytes next to it (a backup without file storage?): files are not imported");
  return { zip, tables, numbers, storage, blobs, inferred, notes };
}

// ------------------------------------------------------------------------------------------------ routing

export type Routed = { doc: ImportDoc; shard: string | null; why?: "skipped" | "orphan" };

/** Where routes are kept: in memory for a ZIP run (parents only), on disk for the delta mode (every document). */
export interface RouteStore {
  get(id: string): string | null | undefined;
  set(table: string, id: string, shard: string | null): void;
}

export interface Pipeline {
  order: string[];
  /** Tables whose routes `via` children need. */
  parents: Set<string>;
  route(table: string, raw: Record<string, unknown>): Routed;
  /** What to warn about the rows routed so far whose variant the source does not tell (`convertRow`): field and count. */
  unsure(table: string): string[];
  /** Nothing is routed any more: the shards of the parents go, the one thing of a pass that grows with the documents. */
  end(): void;
}

/** Whether `shard` has only a copy of `table`: a `.replicated()` table is written in `global:main`. */
export const isCopy = (m: SchemaManifest, table: string, shard: string): boolean => m.tables[table]?.replicated !== undefined && shard !== REPLICATED_SOURCE;

export function documentShape(m: SchemaManifest, table: string): ObjectShape {
  return m.tables[table]!.document;
}

/**
 * What the shard's import checks a document of `table` with: the table's whole manifest entry (`checkImportDoc`: its
 * document, `.e2ee()` and a union table's variants), and the stored document whose files it counts (an encrypted
 * document's are its `_e2ee.files`).
 */
function importShapes(m: SchemaManifest, table: string) {
  return { manifest: m.tables[table]!, files: storedShape(m, table) };
}

/** The document a shard stores for `table` (`storedDocument`): its plaintext one without `.e2ee()`. */
const storedShape = (m: SchemaManifest, table: string): ObjectShape => storedDocument(m.tables[table]!.document, m.tables[table]!.e2ee);
/**
 * What a Convex snapshot row is converted with before `config.transform`: every field of the plaintext document (covered
 * ones optional), plus `_e2ee` (its bytes decode) and `_bi_*`. Unlike the stored shape of a "required" table, covered
 * fields keep their type, so a transform still gets `7n` for a covered `v.int64()`, not `"7"`.
 */
const conversionShapes = new WeakMap<SchemaManifest, Map<string, ObjectShape>>();
const conversionShape = (m: SchemaManifest, table: string): ObjectShape => {
  const t = m.tables[table]!;
  if (!t.e2ee) return t.document;
  let byTable = conversionShapes.get(m);
  if (!byTable) conversionShapes.set(m, (byTable = new Map()));
  let shape = byTable.get(table);
  if (!shape) byTable.set(table, (shape = storedDocument(t.document, { ...t.e2ee, mode: "optional" })));
  return shape;
};

/**
 * A snapshot row as the Ember document `config.transform` gets. A union table's is converted with the first variant it
 * then matches: the export writes an int64 as a string and bytes as base64, so with the merged field (`int64 | string`)
 * one variant's `"7"` could become the other's `7n`. A row that matches none goes through the merged document. Without a
 * discriminator a row may match several that read a field in different ways: the snapshot does not say which one it
 * was, so the first is taken and `unsure` is told the field.
 */
function convertRow(
  m: SchemaManifest,
  table: string,
  raw: Record<string, unknown>,
  tableOfId?: (id: string) => string | undefined,
  unsure?: (field: string) => void,
): Record<string, unknown> {
  const { _id: _i, _creationTime: _c, ...rest } = raw;
  let first: Record<string, unknown> | undefined;
  const differ = new Set<string>();
  for (const variant of m.tables[table]!.variants ?? []) {
    const fields = fromConvexJson(variant, rest) as Record<string, unknown>;
    if (!validate(variant, fields, tableOfId ? { tableOfId } : {}).ok) continue;
    if (!first) {
      first = fields;
      if (!unsure) break;
    } else for (const k of Object.keys(first)) if (encodeJson(first[k]) !== encodeJson(fields[k])) differ.add(k);
  }
  for (const k of differ) unsure?.(k);
  return first ? { ...raw, ...first } : (fromConvexJson(conversionShape(m, table), raw) as Record<string, unknown>);
}

/** The tables a field's ids belong to: one, or several in a union (a union table's variants included). */
function idTablesOf(shape: Shape | undefined): string[] {
  if (shape?.kind === "id") return [shape.table];
  return shape?.kind === "union" ? [...new Set(shape.members.flatMap(idTablesOf))] : [];
}

export function makePipeline(m: SchemaManifest, config: ImportConfig, tables: string[], store?: RouteStore, tableOfId?: (id: string) => string | undefined): Pipeline {
  const via = new Map<string, { field: string; parents: string[] }>();
  // `.within(parent, field)` of the schema says the same as `via: { child: field }`, which overrides it.
  const within = Object.entries(m.tables).flatMap(([t, x]) => (x.within && !t.includes("$") ? [[t, x.within.field] as const] : []));
  for (const [child, field] of Object.entries({ ...Object.fromEntries(within), ...config.via })) {
    if (typeof field !== "string") continue;
    if (!m.tables[child]) throw new Error(`import.config via: ${child} is not a table of the schema`);
    const parents = idTablesOf(m.tables[child]!.document.fields[field]?.shape);
    if (!parents.length) throw new Error(`import.config via: ${child}.${field} must be a v.id(...) field (its table is the parent)`);
    via.set(child, { field, parents });
  }
  // Parents before their children (a cycle cannot be routed).
  const order: string[] = [];
  const state = new Map<string, "visiting" | "done">();
  const visit = (t: string, path: string[]) => {
    if (state.get(t) === "done") return;
    if (state.get(t) === "visiting") throw new Error(`import.config via has a cycle: ${[...path, t].join(" → ")}`);
    state.set(t, "visiting");
    const v = via.get(t);
    for (const p of v?.parents ?? []) if (tables.includes(p)) visit(p, [...path, t]);
    state.set(t, "done");
    order.push(t);
  };
  const sorted = [...tables].sort();
  // The `.replicated()` ones first: a wrong `route` of theirs stops the import, which has written little by then. (Not with a `store`: the
  // state of a delta run says how far it came by the place in this order.)
  if (!store) for (const t of sorted) if (m.tables[t]?.replicated) visit(t, []);
  for (const t of sorted) visit(t, []);
  const parents = new Set([...via.values()].flatMap((v) => v.parents));
  const parentShard = new Map([...parents].map((p) => [p, new Routes()]));
  const unsure = new Map<string, Map<string, number>>();
  return {
    order,
    parents,
    end: () => parentShard.clear(),
    unsure: (table) =>
      [...(unsure.get(table) ?? [])].map(
        ([field, n]) => `${table}.${field}: ${n} document(s) match several variants that read it as different types; the first of them was used (give the variants a discriminator, or set the type in config.transform)`,
      ),
    route(table, raw) {
      // Converted with the plaintext fields and `_e2ee`/`_bi_*` (`conversionShape`): an `.e2ee()` table's `_e2ee` has
      // bytes (`wk`, `iv`, `ct`, `kc`) to decode from base64, and covered fields in clear keep their types for the
      // transform. The stored shape still decides files and the final check.
      const converted = convertRow(m, table, raw, tableOfId, (field) => {
        let fields = unsure.get(table);
        if (!fields) unsure.set(table, (fields = new Map()));
        fields.set(field, (fields.get(field) ?? 0) + 1);
      }) as ImportDoc;
      const doc = config.transform ? config.transform(table, converted) : converted;
      let shard: string | null;
      let why: Routed["why"];
      if (!doc) {
        shard = null;
        why = "skipped";
      } else {
        const v = via.get(table);
        if (v) {
          const ref = doc[v.field];
          const at = (id: string) => (store ? store.get(id) : v.parents.map((p) => parentShard.get(p)!.get(id)).find((s) => s !== undefined));
          shard = typeof ref === "string" ? (at(ref) ?? null) : null;
          if (!shard) why = "orphan";
        } else {
          shard = config.route(table, doc) ?? null;
          if (!shard) why = "skipped";
        }
        if (shard !== null && !SHARD_RE.test(shard)) throw new Error(`import.config route: ${table} ${doc._id} → ${JSON.stringify(shard)} is not a shard name (kind:key)`);
        if (shard !== null && isCopy(m, table, shard)) {
          throw new Error(`import.config: ${table} ${doc._id} → ${JSON.stringify(shard)}, but ${table} is a .replicated() table: its documents go to ${JSON.stringify(REPLICATED_SOURCE)} alone, which sends them to the other shards`);
        }
      }
      const out = doc ?? converted;
      if (store) store.set(table, String(out._id), shard);
      else if (parents.has(table)) parentShard.get(table)!.set(String(out._id), shard);
      return { doc: out, shard, ...(why ? { why } : {}) };
    },
  };
}

/**
 * What an earlier version of the CLI, or a `.replicated()` added since, leaves in a state file: documents of such a table that went to a shard
 * other than `global:main`. They are recorded as imported, and `global:main`, which alone gives them to the shards, does not have them.
 */
export function refuseCopies(m: SchemaManifest, sent: Iterable<{ table: string; shard: string }>): void {
  const found = [...sent].filter((x) => isCopy(m, x.table, x.shard)).map((x) => `${x.table} to ${JSON.stringify(x.shard)}`);
  if (!found.length) return;
  throw new Error(
    `an earlier run of this import sent documents of .replicated() tables to shards that have only a copy of them (${found.slice(0, 5).join(", ")}${found.length > 5 ? ", ..." : ""}), and ${JSON.stringify(REPLICATED_SOURCE)}, their source, may lack them. ` +
      `Run it again with --fresh: every document is sent again, over what the app changed since, and those of such a table go to ${JSON.stringify(REPLICATED_SOURCE)}. ` +
      `A row that Convex has deleted since can stay in such a copy: \`ember export\` names it, and docs/design/contracts.md ("Copies are not imported") says how it goes away`,
  );
}

export async function loadImport(project: Project): Promise<{ manifest: SchemaManifest; config: ImportConfig; documentSize: number; codeHash: string }> {
  const loaded = await loadProjectCode(project);
  const manifest = (loaded.schema as { manifest?: SchemaManifest } | undefined)?.manifest;
  if (!manifest) throw new Error("ember/schema.ts must export default defineSchema({...})");
  if (!loaded.importConfig) throw new Error("ember import needs ember/import.config.ts: export default defineImport({ route(table, doc) { ... } })");
  if (!isImportConfig(loaded.importConfig)) throw new Error("ember/import.config.ts must `export default defineImport({...})` (from @freecorps/ember-server)");
  // The shard's document limit (`defineApp({ limits })`, else the default): the same check runs here and there.
  const limits = (loaded.app as { limits?: { documentSize?: unknown } } | undefined)?.limits;
  const documentSize = typeof limits?.documentSize === "number" ? limits.documentSize : DEFAULT_LIMITS.documentSize;
  return { manifest, config: loaded.importConfig, documentSize, codeHash: loaded.codeHash ?? "" };
}

/** Snapshot tables that are imported, and the schema check against the Ember schema. */
function plan(snap: ConvexSnapshot, m: SchemaManifest, config: ImportConfig): { tables: string[]; foreignIds: ForeignIds; warnings: string[] } {
  const skip = new Set(config.skip ?? []);
  const warnings = [...snap.notes];
  const tables: string[] = [];
  for (const t of [...snap.tables.keys()].sort()) {
    if (skip.has(t)) continue;
    if (!m.tables[t] || t.includes("$")) warnings.push(`table ${t} of the snapshot is not in ember/schema.ts: not imported (add it, or list it in skip)`);
    else tables.push(t);
  }
  for (const t of Object.keys(m.tables).sort()) if (!t.includes("$") && !snap.tables.has(t) && !skip.has(t)) warnings.push(`table ${t} of ember/schema.ts is not in the snapshot`);
  const convex: Record<string, string> = {};
  for (const [t, n] of snap.numbers) if (m.tables[t] && !t.includes("$")) convex[String(n)] = t;
  return { tables, foreignIds: { convex }, warnings };
}

/** Field-level schema check on the first `n` documents of each table (before anything is uploaded). */
async function sampleCheck(snap: ConvexSnapshot, m: SchemaManifest, tables: string[], tableOfId: (id: string) => string | undefined, n = 500): Promise<string[]> {
  const out: string[] = [];
  for (const t of tables) {
    // The stored document: `_e2ee` and `_bi_*` are fields of an `.e2ee()` table, and an envelope's bytes decode.
    const shape = storedShape(m, t);
    // What a write must match: a union table's variants (a document mixing two is refused by the import too).
    const write = m.tables[t]!.e2ee ? shape : writeShapeOf(m.tables[t]!);
    const unknown = new Map<string, number>();
    const invalid = new Map<string, number>();
    let i = 0;
    for await (const line of snap.zip.lines(snap.tables.get(t)!)) {
      if (i++ >= n) break;
      const raw = JSON.parse(line) as Record<string, unknown>;
      const { _id: _i, _creationTime: _c, ...rest } = raw;
      for (const k of Object.keys(rest)) if (!shape.fields[k]) unknown.set(k, (unknown.get(k) ?? 0) + 1);
      const r = validate(write, m.tables[t]!.variants ? convertRow(m, t, rest, tableOfId) : fromConvexJson(shape, rest), { tableOfId });
      if (!r.ok) invalid.set(r.path, (invalid.get(r.path) ?? 0) + 1);
    }
    const inferred = snap.inferred.get(t);
    for (const [k, c] of unknown) out.push(`${t}.${k}: field in ${c} of the first ${Math.min(i, n)} documents, not in ember/schema.ts${inferred ? ` (Convex inferred: ${inferred.slice(0, 200)})` : ""}`);
    for (const [p, c] of invalid) out.push(`${t}: ${c} of the first ${Math.min(i, n)} documents fail the Ember schema at ${p || "(document)"}`);
  }
  return out;
}

// ------------------------------------------------------------------------------------------------ admin client

export class AdminClient {
  private readonly t: ImportTarget;
  /** `t.url` as checked (secure-url.ts): every request is built from this, not from the caller's object. */
  private readonly base: URL;
  private readonly patienceMs: number | null;
  /** Called when the target is too busy, or does not answer. */
  onBusy: (why: unknown) => void = () => {};
  /** Whether the target answered anything yet. */
  private answered = false;
  /** `patienceMs`: a request without an answer (Cloudflare's own 404 page is none), or with a 429 or a 5xx, is repeated for so long (5 s while the target has not answered at all: it may not be there); without it, up to four times, and no 429. */
  constructor(t: ImportTarget, o: { patienceMs?: number } = {}) {
    this.base = checkCredentialUrl(t.url);
    this.t = t;
    this.patienceMs = o.patienceMs ?? null;
  }

  /**
   * `path` (always an absolute path, `/api/...`: `apiUrl` takes nothing else) on the checked base. An absolute URL in
   * `path` would replace the base (`new URL` ignores it then), so the token only ever goes to the origin that was
   * checked.
   */
  private resolve(path: string): URL {
    const direct = new URL(path, this.base);
    if (direct.origin !== this.base.origin) throw new Error(`Refusing to send the admin token to ${direct.origin}: this client was opened for ${this.base.origin}`);
    // Under the base's own path (a runtime mounted with `basePath`), not at the origin's root.
    return apiUrl(this.base, path, this.t.unlisted);
  }

  async call<T>(method: "GET" | "POST" | "PUT", path: string, body?: unknown, headers: Record<string, string> = {}): Promise<T> {
    const url = this.resolve(path);
    const init = {
      method,
      headers: { ...(body !== undefined && !(body instanceof Uint8Array) ? { "content-type": "application/json" } : {}), ...headers },
      ...(body === undefined ? {} : { body: body instanceof Uint8Array ? (body as Uint8Array<ArrayBuffer>) : encodeJson(body) }),
    };
    return this.repeated(url, init, async (res) => {
      const text = await res.text();
      let json: { ok?: boolean; value?: T; error?: { code: string; message: string } } = {};
      try {
        json = decodeJson(text) as typeof json;
      } catch {
        // not JSON
      }
      if (res.ok && json.ok) return json.value as T;
      const err = Object.assign(new Error(`${method} ${url.pathname}: ${res.status} ${json.error?.code ?? ""} ${json.error?.message ?? text.slice(0, 300)}`.trim()), { status: res.status, code: typeof json.error?.code === "string" ? json.error.code : undefined });
      throw err;
    });
  }

  /** `read` of the answer. Its error has the number of `attempts`: after the first, an earlier one may have been done. */
  private async repeated<T>(url: URL, init: RequestInit, read: (res: Response) => Promise<T>): Promise<T> {
    const start = Date.now();
    for (let attempt = 1; ; attempt++) {
      let wait = 250 * 2 ** attempt;
      try {
        const res = await directFetch(this.t.fetch)(url, { ...init, headers: { authorization: `Bearer ${this.t.adminToken}`, ...init.headers } });
        // The runtime answers a 404 in JSON. A page is of Cloudflare, which does not have a new workers.dev address everywhere yet: no answer.
        if (res.status === 404 && /^text\/html\b/i.test(res.headers.get("content-type") ?? "")) throw new Error(`${init.method ?? "GET"} ${url.pathname}: 404 with a page, not an answer of Ember: is this the address of an Ember deployment? (A new workers.dev address answers so for some seconds.) ${(await res.text()).slice(0, 100)}`);
        this.answered = true;
        return await read(res);
      } catch (e) {
        const { status, code } = e as { status?: number; code?: string };
        Object.assign(e as object, { attempts: attempt });
        const busy = status === undefined || status === 429 || status >= 500;
        // (A 5xx with the shard's own code is its answer: only a pause of the shard is waited for, in its words, `Unavailable`, or in the
        // Worker's for a shard that is overloaded or starts again, `unavailable`.)
        const patient = this.patienceMs !== null && busy && (status === undefined || status === 429 || code === undefined || code.toLowerCase() === "unavailable");
        if (patient) {
          this.onBusy(e);
          wait = Math.min(wait, 15_000) * (0.75 + Math.random() / 2);
          if (Date.now() + wait - start > (this.answered ? this.patienceMs! : Math.min(5000, this.patienceMs!))) throw e;
        } else if (attempt >= 4 || !busy || status === 429) throw e;
      }
      await new Promise((r) => setTimeout(r, wait));
    }
  }

  /** The runtime's admin features (none: it is older than the list), and where it lists its shards. */
  async capabilities(): Promise<{ features: string[]; layout: string | null }> {
    return this.repeated(this.resolve("/api/_ember/capabilities"), {}, async (res) => {
      const text = await res.text();
      if (res.status === 404) return { features: [], layout: null };
      if (!res.ok) throw Object.assign(new Error(`GET /api/_ember/capabilities: ${res.status} ${text.slice(0, 300)}`), { status: res.status });
      let answer: { features?: unknown; directory?: { layout?: unknown } };
      try {
        answer = JSON.parse(text) as typeof answer;
      } catch {
        // (With its status: an answer that is no JSON is not one to wait for.)
        throw Object.assign(new Error(`GET /api/_ember/capabilities: ${res.status} ${text.slice(0, 300)}: is this the address of an Ember deployment?`), { status: res.status });
      }
      const { features, directory } = answer;
      return { features: Array.isArray(features) ? features.filter((f): f is string => typeof f === "string") : [], layout: typeof directory?.layout === "string" ? directory.layout : null };
    });
  }

  /** A GET whose body is bytes (`files/content`). */
  async bytes(path: string): Promise<Uint8Array> {
    return this.repeated(this.resolve(path), {}, async (res) => {
      if (!res.ok) throw Object.assign(new Error(`GET ${path}: ${res.status} ${(await res.text()).slice(0, 300)}`), { status: res.status });
      return new Uint8Array(await res.arrayBuffer());
    });
  }
}

/** The first few of `count` ids, for a message. */
export const someIds = (ids: readonly string[], count = ids.length) => `${ids.slice(0, 5).map((x) => JSON.stringify(x.slice(0, 100))).join(", ")}${count > Math.min(5, ids.length) ? ", ..." : ""}`;

/**
 * `import/finish`. `missing`: what it says of files and bodies that documents name and the shard does not have: the collector took them, or
 * they never came. The documents are written all the same, so nothing else would tell. An older runtime does not say it.
 * `moved`: how many imported documents of the shard are not at the very time they came with (`movedText`).
 */
export async function finishImport(admin: AdminClient, shard: string): Promise<{ missing: string | null; moved: number }> {
  const { missingFiles: f, moved = 0 } = await admin.call<Partial<ImportFinishResult>>("POST", "/api/_ember/import/finish", { shard });
  if (!f?.count) return { missing: null, moved };
  const missing = `${shard}: its documents name ${f.count} file(s) or v.blob() bodies that this shard does not have (${someIds(f.ids, f.count)}): import again from a snapshot or an export that has their bytes`;
  return { missing, moved };
}

/**
 * The hash of each of `tables` in `shard`, with its old rows in R2 (`.retain()`). `several`: the runtime answers for more than one at a time.
 * `lost`: hears of a file of old rows that R2 does not have as it was written.
 */
export async function hashTables(admin: AdminClient, shard: string, tables: readonly string[], several: boolean, lost: (line: string) => void = () => {}): Promise<Map<string, DocSetHash>> {
  for (let n = 1; ; n++) {
    try {
      return await hashesOf(admin, shard, tables, several, lost);
    } catch (e) {
      // (Its archive changed between two pages.)
      if ((e as { code?: string }).code !== "ArchiveChanged" || n === 3) throw e;
    }
  }
}
async function hashesOf(admin: AdminClient, shard: string, tables: readonly string[], several: boolean, lost: (line: string) => void): Promise<Map<string, DocSetHash>> {
  const out = new Map(tables.map((t) => [t, new DocSetHash()]));
  let cold: ColdMark | undefined;
  const get = <T>(q: Record<string, string>, after: string | number | null) => admin.call<T>("GET", `/api/_ember/import/hash?${new URLSearchParams({ shard, ...q, limit: "2000", ...(after === null ? {} : { after: String(after) }) })}`);
  // (A URL has room for so many names.)
  for (let i = 0; i < tables.length; i += several ? 50 : 1) {
    const some = tables.slice(i, i + 50);
    for (let after: string | number | null = null; ; ) {
      const page: { tables: ImportHashesPage["tables"]; next: string | number | null; cold?: ColdMark } = several
        ? await get<ImportHashesPage & { cold?: ColdMark }>({ tables: some.join(","), cold: cold?.mark ?? "1" }, after)
        : await get<ImportHashPage>({ table: some[0]! }, after).then((p) => ({ tables: [{ table: some[0]!, ...p }], next: p.next }));
      for (const t of page.tables) out.get(t.table)!.merge(t);
      cold = page.cold;
      if ((after = page.next) === null) break;
    }
  }
  // (None in a runtime that does not say, or in a shard whose rows never leave.)
  for (let after: number | null = cold?.files ? 0 : null; after !== null; ) {
    const page: { tables: ImportHashesPage["tables"]; lost: Array<{ key: string; table: string; documents: number; problem: string }>; next: number | null } = await admin.call("GET", `/api/_ember/import/cold?${new URLSearchParams({ shard, cold: cold!.mark, hash: "1", after: String(after) })}`);
    for (const t of page.tables) out.get(t.table)?.merge(t);
    for (const f of page.lost) lost(`${shard}: ${f.documents} old rows of ${f.table} and what is below them cannot be compared: ${f.problem} (${f.key})`);
    after = page.next;
  }
  return out;
}

/** What became of documents of one time, in words; null: there are none. */
export const movedText = (n: number): string | null =>
  n ? `${n} document(s) had the _creationTime of another one of their table, or came right behind such a pair: they are a few steps of 0.24 µs later, in Convex's order, and \`ember import verify\` compares the time they came with` : null;

/**
 * Tells `shard` of files that the source does not have, whose ids its documents still hold: the shard does not lack them. The answer:
 * those that the shard has all the same. (null: an older runtime, which does not listen, and says that it lacks them.)
 */
export async function sendDeleted(admin: AdminClient, shard: string, ids: readonly string[]): Promise<string[] | null> {
  const here: string[] = [];
  let told = true;
  for (let i = 0; i < ids.length; i += 1000) {
    const r = await admin.call<Partial<ImportFilesResult>>("POST", "/api/_ember/import/files", { shard, rows: [], deleted: ids.slice(i, i + 1000) });
    if (r.here) here.push(...r.here);
    else told = false;
  }
  return told ? here : null;
}

/** What an import lacks at its end, in words, from the shards that said so; null: nothing. */
export function importLacks(shards: readonly string[]): string | null {
  if (!shards.length) return null;
  const names = `${shards.slice(0, 10).join(", ")}${shards.length > 10 ? ", ..." : ""}`;
  return `the import is not whole: the documents of ${shards.length} shard(s) name files or v.blob() bodies that the shard does not have (${names}; named above)`;
}

// ------------------------------------------------------------------------------------------------ import

const emptyTable = (): TableReport => ({ read: 0, imported: 0, invalid: 0, skipped: 0, orphans: 0, shards: {} });

/** What a pass over the snapshot found, and the plan of what is still to be sent (null: nothing, or a dry run). */
type Pass = { tables: Record<string, PassTable & { valid: number }>; warnings: string[]; refs: Map<string, Set<string>>; digest: string; routes: Record<string, string>; plan: { id: string; dir: string; /** That get documents of it. */ shards: number } | null; left?: Left | undefined };

export async function importConvex(o: ConvexImportOptions): Promise<ConvexImportReport> {
  const log = o.log ?? (() => {});
  if (o.dryRun && (o.plan || o.digest !== undefined || o.partition)) throw new Error("--dry-run checks the whole snapshot and makes no plan: leave --plan, --digest and --partition out");
  if (o.partition && !o.plan && o.digest === undefined) throw new Error("--partition needs --digest, so that every machine loads the same plan: `ember import convex <snapshot.zip> --plan` prints it, and sends nothing");
  if (!o.dryRun && !o.target) throw new Error("ember import convex: no target (pass --env or --url, or --dry-run)");
  const { manifest, config, documentSize, codeHash } = await loadImport(o.project);
  const snap = await openConvexSnapshot(o.zip);
  let opened: Opened | null = null;
  let release = () => {};
  try {
    const p = plan(snap, manifest, config);
    const prefixes = new Map(Object.entries(manifest.tables).map(([n, t]) => [t.idPrefix, n]));
    const tableOfId = (id: string) => {
      const e = parseId(id);
      if (e) return prefixes.get(e.prefix);
      const n = convexTableNumber(id);
      return n === undefined ? undefined : p.foreignIds.convex?.[String(n)];
    };
    const warnings = [...p.warnings, ...(await sampleCheck(snap, manifest, p.tables, tableOfId))];
    for (const w of warnings) log(`warning: ${w}`);
    const only = o.only?.length ? new Set(o.only) : null;
    const named = [...p.tables, ...(snap.storage ? ["_storage"] : [])]; // (`_storage`: the files alone, once the documents are there.)
    for (const t of only ?? []) if (!named.includes(t)) throw new Error(`--only ${t}: not a table this snapshot imports (${named.join(", ") || "none"})`);
    const report: ConvexImportReport = {
      dryRun: !!o.dryRun,
      tables: Object.fromEntries(p.tables.map((t) => [t, emptyTable()])),
      files: { entries: 0, imported: 0, skipped: 0, missingBytes: 0, shaMismatch: 0, uploads: 0 },
      digest: null,
      warnings,
      invalid: [],
      shards: [],
      foreignIds: p.foreignIds,
      stateFile: null,
      invalidFile: null,
    };
    const admin = o.target ? new AdminClient(o.target, { patienceMs: o.patienceMs ?? 300_000 }) : null;
    let waited = -Infinity;
    const waits = (why: unknown) => {
      if (Date.now() - waited < 60_000) return;
      waited = Date.now();
      log(`the target is busy or cannot be reached, and each request is sent again for a while: ${(why as Error).message}`);
    };
    if (admin) admin.onBusy = waits;
    const files = o.target ? importPaths(o.project, o.zip, o.target.url, o.partition) : null;
    const mine = isMine(o.partition);
    const pipe = makePipeline(manifest, config, p.tables, undefined, tableOfId);
    const upload = new Set(p.tables.filter((t) => !only || only.has(t)));
    const sends = pipe.order.filter((t) => upload.has(t));
    // (The pass of `--fresh` writes a file of its own, which `startPlan` puts in the place of the old one.)
    let invalidFile = files?.invalid;
    const recordInvalid = (table: string, shard: string | null, id: string | null, message: string) => {
      if (report.invalid.length < 100) report.invalid.push({ table, id, shard, message });
      if (files && !o.dryRun) appendFileSync(invalidFile!, `${JSON.stringify({ table, shard, id, message })}\n`);
    };
    const passed = (pass: Record<string, PassTable>) => {
      for (const [t, { read, invalid, skipped, orphans, elsewhere, shards }] of Object.entries(pass)) Object.assign(report.tables[t]!, { read, invalid, skipped, orphans, ...(elsewhere === undefined ? {} : { elsewhere }), shards });
      report.shards = [...new Set(Object.values(pass).flatMap((x) => Object.keys(x.shards)))].sort();
    };
    const pass = (from: Opened | null, replaces: string[] = []) => passOver({ replaces, mine, o, snap, config, manifest, documentSize, pipe, upload, sends, files, from, tableOfId, print: codeHash, log, recordInvalid });

    if (o.dryRun || !files || !admin) {
      if (files && o.fresh) opened = await openImport(files, { look: true, fresh: true }, () => {}, log);
      const found = await pass(opened);
      passed(found.tables);
      for (const [t, x] of Object.entries(found.tables)) report.tables[t]!.imported = x.valid;
      warnings.push(...found.warnings);
      const shards = new Set(report.shards);
      await importFiles(o, snap, config, found.refs, report, shards, log, null);
      report.shards = [...shards].sort();
      warn(report, log, unlistedText(new Map(await unlistedByShard(snap, found.refs)), ": the documents keep the ids. A file that was deleted in Convex while a document named it looks like this"));
      return report;
    }

    // ---- what earlier runs left, and the plan
    mkdirSync(files.dir, { recursive: true });
    release = onlyRun(files.lock, `this import (${resolve(o.zip)} into ${o.target!.url})`, { log });
    warnOfOthers(files, o.target!.url, log);
    oneDivision(files, files.whole, o.partition, false, log);
    const was = (opened = await openImport(files, { look: false, fresh: !!o.fresh }, (sent) => refuseCopies(manifest, sent), log));
    rmSync(`${files.invalid}.tmp`, { force: true });
    if (was.gap) log(`warning: an earlier run of this import left no whole record of where it sent its documents (an older ember did it, or the file is gone). ${CANNOT_TELL}`);
    // (Asked for once something is to be sent: a finished import sends nothing.)
    let has: ReturnType<AdminClient["capabilities"]> | undefined;
    const runtime = () => (has ??= admin.capabilities());
    const loads = async () => (await runtime()).features.includes("import/load");
    const concurrency = o.concurrency ?? 64;
    const answered = (live: LivePlan, shard: string, n: number, tables: ImportLoadTable[]) => {
      live.note({ a: shard, n, r: tables.map((t) => [t.written, t.invalid.length]) });
      for (const { table, invalid } of tables) for (const x of invalid) recordInvalid(table, shard, x.id, x.message);
    };
    // What became of the requests that a stop left without an answer. A shard that does not have its own takes it no more (--fresh may send
    // nothing to that shard, and then nothing else would refuse a late copy).
    if (was.live && was.live.unanswered().length && (await loads())) {
      const { live } = was;
      const refused: string[] = [];
      // (The run that wrote it may have been stopped before it was on the disk. A number that a shard has closed must not be lost.)
      await live.log.sync();
      const window = new Window<{ shard: string; n: number; bytes: number; bodyBytes: number }>(concurrency, async ({ shard, n }) => {
        const body = { shard, plan: live.meta.id, number: n, ...(live.meta.replaces?.length ? { replaces: live.meta.replaces } : {}), close: true };
        const a = await admin.call<ImportLoadAnswer>("POST", "/api/_ember/import/load", body).catch((e: Error & { status?: number }) => {
          // (Without an answer, or without the right token, nothing else would get through either.)
          if (!e.status || e.status < 400 || e.status > 499 || e.status === 401 || e.status === 403) throw e;
          if (o.fresh) return void refused.push(shard);
          throw new Error(`${shard} does not say what became of the last request that an earlier run sent it, and to send its documents again could write over what the app changed since: ${e.message}. Nothing was sent now. --fresh goes on without its answer, and sends every document again`);
        });
        if (!a || (a.state === "late" && o.fresh)) return;
        if (a.state === "late") throw new Error(`${shard} has had a later request of this import than ${files.state} knows of: another copy of this folder may be importing the same snapshot. Nothing was sent now. Where no other one is, --fresh takes over, and sends every document again`);
        if (a.state === "applied") answered(live, shard, n, a.tables);
        else live.note({ a: shard, n, no: true });
      });
      for (const x of live.unanswered()) if (!window.over) await window.push({ ...x, bytes: 0, bodyBytes: 0 });
      await window.end();
      await live.log.sync();
      // (They go again now, and are judged again.)
      if (o.fresh) report.invalid.length = 0;
      if (refused.length) warn(report, log, `${refused.length} shard(s) do not say what became of the last request that an earlier run sent them, whose documents may be there (${someIds(refused.sort())})`);
    }
    const replaces = was.live ? [...(was.live.meta.replaces ?? []), was.live.meta.id].slice(-20) : was.lost === undefined ? [] : [was.lost];
    let refs: Map<string, Set<string>>;
    let routes: Record<string, string>;
    const differs = ({ digest, routes }: { digest: string; routes: Record<string, string> }) => {
      report.digest = digest;
      // (`Moves` has seen this machine's own.)
      const other = o.partition && !o.fresh ? Object.keys(routes).filter((t) => (was.state?.routes?.[t] ?? routes[t]) !== routes[t]) : [];
      if (other.length) {
        throw new Error(
          `\`route\` (or \`transform\`) in ember/import.config.ts has changed since this import began: it gives documents of ${other.join(", ")} another shard now, or one to some that had none, and those may be of other machines, which this one cannot tell apart. Nothing was sent. ` +
            `Put the earlier one back to go on, or run it with --fresh on every machine: every document is then sent to the shard that it has now, over what the app changed there, and the copies in the old shards stay. Where no machine has sent anything yet, --fresh loses nothing. For an environment that nobody uses yet, a new, empty one is the clean way`,
        );
      }
      if (o.digest === undefined || o.digest === digest) return;
      throw new Error(`the plan of this run has the digest ${digest}, and --digest is ${o.digest}: \`route\` or \`transform\` in ember/import.config.ts gives some document another shard here, or the snapshot, the config or --only is another one than --plan had. Nothing was sent. A config that reads the clock, a local file or random numbers does this on two machines`);
    };
    // (`digest`: the plan of a run before this one that only made it. With another code it is made again: the digest says nothing of what is in
    // a document. So it is with --strict where the pass found invalid documents: it stops at the first one.)
    const follow = was.live && !o.fresh && (was.live.used || (o.digest !== undefined && was.live.meta.digest === o.digest)) && was.live.meta.print === printOf(codeHash, manifest) && was.live.meta.sends.join() === sends.join() && (was.live.used || !o.strict || Object.values(was.live.meta.pass).every((x) => !x.invalid)) ? was.live : null;
    if (follow) {
      log(`resuming the import recorded in ${files.state} (--fresh starts over), with its plan of ${follow.meta.made}`);
      passed(follow.meta.pass);
      for (const w of follow.meta.warnings) warn(report, log, w);
      refs = await readRefs(follow.dir, follow.meta.refs);
      differs(follow.meta);
      routes = follow.meta.routes;
    } else {
      await settle(files, was, { fresh: !!o.fresh });
      if (was.state && !o.fresh) {
        refuseCopies(manifest, sentCopies(manifest, was));
        log(`resuming the import recorded in ${files.state} (--fresh starts over)`);
      }
      if (o.fresh) writeFileSync((invalidFile = `${files.invalid}.tmp`), "");
      const found = await pass(was, replaces);
      try {
        differs(found);
      } catch (e) {
        if (found.plan) rmSync(found.plan.dir, { recursive: true, force: true });
        if (found.left) rmSync(found.left.file, { force: true });
        throw e;
      }
      passed(found.tables);
      warnings.push(...found.warnings);
      refs = found.refs;
      routes = found.routes;
      if (found.plan && found.plan.shards * (o.partition?.n ?? 1) > MANY_SHARDS && (await runtime()).layout === "global") {
        warn(report, log, `this import writes to ${o.partition ? `about ${found.plan.shards * o.partition.n}` : found.plan.shards} shards, and each new one is a row that \`global:main\` writes in this environment's older shard catalog: \`ember shards directory migrate\` moves it to one that takes them in parallel. Better before the import`);
      }
      await startPlan(files, was, found, o.target!.url, !!o.fresh);
      invalidFile = files.invalid;
    }
    oneDivision(files, files.whole, o.partition, true, log);
    const state = was.state!;
    const save = () => saveState(files, state);
    report.stateFile = files.state;
    report.invalidFile = files.invalid;
    if (state.left) report.movedFile = state.left.file;
    const count = () => {
      for (const t of p.tables) {
        const [r, x, now] = [report.tables[t]!, state.tables[t], was.live?.totals.get(t)];
        r.imported = (x?.imported ?? 0) + (now?.imported ?? 0);
        r.invalid += (x?.invalid ?? 0) + (now?.invalid ?? 0);
      }
    };

    if (o.plan) {
      count();
      const parts = was.live?.meta.parts ?? [];
      report.planned = parts.reduce((n, x) => n + x.docs, 0) - (was.live?.sentLines() ?? 0);
      if (o.fresh && state.sent) warn(report, log, "earlier runs of this import sent documents, and this plan starts over: the next run sends every document again, over what the app changed since. Only an environment that nobody uses yet, or an import whose `route` has changed, needs that");
      return report;
    }
    if (o.partition) {
      // (Before anything is sent. A later run compares with it: a machine's own files say nothing of the documents of the others.)
      state.routes = { ...state.routes, ...Object.fromEntries(Object.entries(routes).filter(([t]) => t === "_storage" || upload.has(t))) };
      save();
    }

    // ---- load
    const begun = new Set<string>();
    // Before every write to a shard: the foreign-id map once, and only the tables that get documents there are prepared for them (a rebuild
    // each, for good).
    const begin = async (shard: string, table?: string) => {
      const k = `${shard} ${table ?? ""}`;
      if (begun.has(k) || (table === undefined && begun.has(shard))) return;
      await admin.call("POST", "/api/_ember/import/begin", { shard, foreignIds: p.foreignIds, tables: table === undefined ? [] : [table], blobs: true });
      begun.add(shard).add(k);
    };
    if (was.live) {
      const { live } = was;
      const several = await loads();
      const head = `"plan":${JSON.stringify(live.meta.id)},"foreignIds":${JSON.stringify(p.foreignIds)},"blobs":true,${live.meta.replaces?.length ? `"replaces":${JSON.stringify(live.meta.replaces)},` : ""}`;
      let batches = 0;
      const [start, total] = [Date.now(), live.meta.parts.reduce((n, x) => n + x.docs, 0)];
      let [sent, said] = [0, start];
      const send = async (r: LoadRequest) => {
        const { shard } = r;
        const tables = r.tables.map((t) => ({ ...t, name: live.meta.tables[t.table]! }));
        const n = live.next(shard);
        if (r.docs) batches++;
        live.note({ s: shard, n, d: tables.map((t) => [t.name, t.from, t.to]), ...(several ? {} : { old: true }) });
        await live.log.sync();
        let writing = false;
        let res: ImportLoadTable[] = tables.map((t) => ({ table: t.name, written: 0, invalid: [] }));
        try {
          if (!several) await begin(shard, r.docs ? tables[0]!.name : undefined);
          // Before the documents that name them.
          await sendBodies(admin, shard, r.bodies);
          writing = r.docs > 0;
          // The documents are wire JSON already: spliced into the body, not re-encoded.
          const text = (t: (typeof tables)[number]) => `"table":${JSON.stringify(t.name)},"docs":[${t.docs.join(",")}]`;
          const post = <T>(path: string, more: string) =>
            admin.call<T>("POST", `/api/_ember/import/${path}`, new TextEncoder().encode(`{"shard":${JSON.stringify(shard)},${o.strict ? '"strict":true,' : ""}${more}}`), { "content-type": "application/json" });
          if (writing && !several) res = [{ ...res[0]!, ...(await post<ImportBatchResult>("batch", text(tables[0]!))) }];
          else if (writing) {
            const answer = await post<ImportLoadAnswer>("load", `${head}"number":${n},"tables":[${tables.map((t) => `{${text(t)}}`).join(",")}]`);
            if (answer.state !== "applied") throw new Error(`${shard} did not take request ${n} of this import (${answer.state}): another run of it may have asked for its answer. Run it again: it goes on`);
            res = answer.tables;
            begun.add(shard);
          }
        } catch (e) {
          if (!writing || refusedWhole(e)) live.note({ a: shard, n, no: true });
          throw e;
        }
        answered(live, shard, n, res);
        for (const t of tables) sent += t.to - t.from;
        if (Date.now() - said > 5000) {
          said = Date.now();
          log(`${sent} documents sent in ${Math.round((said - start) / 1000)} s (${Math.round((1000 * sent) / (said - start))}/s) of ${total} in this import's plan`);
        }
      };
      const window = new Window<LoadRequest>(concurrency, send, () => o.stopAfterBatches !== undefined && batches >= o.stopAfterBatches);
      admin.onBusy = (why) => {
        window.busy();
        waits(why);
      };
      const cut = { docs: Math.min(o.batchDocs ?? 500, several ? LOAD_MAX_DOCS : Infinity), bytes: o.batchBytes ?? 1_500_000, bodyBytes: BODY_BUFFER, several };
      await loadParts(live.dir, live.left(), window, cut, (s, t) => live.done(s, live.meta.tables[t]!), concurrency, o.sortBytes);
      await window.end();
      if (live.left().length) {
        // As a crash would leave it.
        count();
        report.interrupted = true;
        return report;
      }
      await settle(files, was, { done: true });
    } else if (sends.some((t) => !state.tables[t]?.done)) {
      for (const t of sends) state.tables[t] = { imported: 0, invalid: 0, ...state.tables[t], done: true };
      save();
    }
    count();
    for (const t of pipe.order) {
      const r = report.tables[t]!;
      log(`${t}: ${r.read} read, ${r.imported} imported, ${r.invalid} invalid, ${r.skipped} skipped${r.orphans ? `, ${r.orphans} without a parent` : ""}${r.elsewhere ? `, ${r.elsewhere} of other machines` : ""}, ${Object.keys(r.shards).length} shard(s)`);
    }

    // ---- files, and the end of each shard
    const shards = new Set(report.shards);
    const open = new Set(state.open);
    const lacking = new Set(state.again);
    let lacks = new Map<string, string>();
    let saved = Date.now();
    const progress = () => {
      state.open = [...open].sort();
      state.again = [...lacking].sort();
      saved = Date.now();
      save();
    };
    /** `again`: the shards that lack files which an earlier run had sent, or had no shard for. */
    const sendFiles = async (again: ReadonlySet<string>) => {
      const before = open.size;
      for (const shard of await fileShards(o, snap, config, refs, state, again, mine)) open.add(shard);
      if (open.size > before) {
        state.sent = true;
        progress();
      }
      report.files = { entries: 0, imported: 0, skipped: 0, missingBytes: 0, shaMismatch: 0, uploads: report.files.uploads };
      await importFiles(o, snap, config, refs, report, shards, log, { admin, concurrency, state, save, begin, again, mine, busy: waits });
    };
    const movedBy = new Map<string, number>();
    const finish = async () => {
      if (!open.size) return;
      lacks = new Map();
      const window = new Window<{ shard: string; bytes: number; bodyBytes: number }>(concurrency, async ({ shard }) => {
        const { missing, moved } = await finishImport(admin, shard).catch((e: Error & { code?: string }) => {
          // (An earlier `route` named it, and its request may have been under way at the stop. Nothing can have been written there.)
          if (e.code !== "bad_shard" || shards.has(shard)) throw e;
          return { missing: null, moved: 0 };
        });
        movedBy.set(shard, moved);
        if (missing) lacks.set(shard, missing);
        // (Where nothing goes now, only copies are left that `--fresh` has named: no later run brings what they lack.)
        if (missing && shards.has(shard)) lacking.add(shard);
        else {
          lacking.delete(shard);
          open.delete(shard);
        }
        // (Not for each: the state names every shard that is open. One that is finished twice is as it was.)
        if (Date.now() - saved > 1000) progress();
      });
      try {
        for (const shard of [...open].sort()) if (!window.over) await window.push({ shard, bytes: 0, bodyBytes: 0 });
        await window.end();
      } finally {
        progress();
      }
    };
    const [had, went] = [new Set(state.again), state.files.line > 0 || state.files.done];
    await sendFiles(had);
    const [dead, here] = [new Map<string, string[]>(), new Map<string, string[]>()];
    for (const [shard, ids] of await unlistedByShard(snap, refs)) {
      // (Not to a shard that no document was sent to: `--only`.)
      if (!open.has(shard)) continue;
      const has = await sendDeleted(admin, shard, ids);
      // An older runtime says itself, at its end, what it lacks.
      if (!has) continue;
      const kept = new Set(has);
      if (kept.size) here.set(shard, has);
      if (kept.size < ids.length) dead.set(shard, ids.filter((id) => !kept.has(id)));
    }
    warn(report, log, unlistedText(dead, ", and their shards do not have them: the documents keep the ids, for which `getUrl` answers null. A file that was deleted in Convex while a document named it looks like this"));
    warn(report, log, unlistedText(here, ", but their shards have them, from an earlier import or another source: they stay as they are"));
    await finish();
    // Files went before some of these documents did, which had no shard then.
    const late = new Set([...lacking].filter((s) => !had.has(s)));
    if (went && late.size) {
      await sendFiles(late);
      await finish();
    }
    report.shards = [...shards].sort();
    for (const [, missing] of [...lacks].sort(([a], [b]) => (a < b ? -1 : 1))) warn(report, log, missing);
    if (lacking.size) report.missing = [...lacking].sort();
    const moved = [...movedBy.values()].reduce((a, b) => a + b, 0);
    if (moved) report.moved = moved;
    if (state.left) warn(report, log, leftText(state.left));
    return report;
  } finally {
    try {
      await (opened as Opened | null)?.close();
    } finally {
      release();
      await snap.zip.close();
    }
  }
}

const warn = (report: ConvexImportReport, log: (l: string) => void, text: string | null): void => {
  if (text === null) return;
  report.warnings.push(text);
  log(`warning: ${text}`);
};

/** The shard took none of the request: its own answer, and to the first copy of it. */
const refusedWhole = (e: unknown): boolean => {
  const { attempts, status, code } = e as { attempts?: number; status?: number; code?: string };
  return attempts === 1 && code !== undefined && status !== undefined && status >= 400 && status < 500;
};

/** Of the schema and the project's code, `import.config.ts` with all that it imports: a plan is gone on with only under the same. */
const printOf = (codeHash: string, m: SchemaManifest): string => createHash("sha256").update(`1\n${codeHash}\n${JSON.stringify(m)}`).digest("hex");

/** Where the record says that documents of `.replicated()` tables were sent. */
function* sentCopies(m: SchemaManifest, { places }: Opened): Generator<{ table: string; shard: string }> {
  for (const table of places?.tables() ?? []) {
    if (m.tables[table]?.replicated === undefined) continue;
    const found = new Set<string>();
    const place = places!.reader(table);
    for (let line = 1; line <= places!.end(table); line++) {
      const shard = place(line)?.[0];
      if (shard) found.add(shard);
    }
    for (const shard of found) yield { table, shard };
  }
}

/** Above this a warning: an object holds 10 GB. */
const LARGE_SHARD = 8e9;

/**
 * About what the indexes add to a document's JSON in an imported table: each one's key, in the row and in the index's tree. From
 * `bench:storage`, whose documents have 533 bytes of JSON and 14 indexes: they take 1,185 bytes with `.shard()` and 2,208 without. (The row
 * alone takes about as much as its JSON.)
 */
export const indexBytes = (t: SchemaManifest["tables"][string]): number => Object.keys(t.indexes).length * (t.shard ? 47 : 120);

/** More new shards than this in the older catalog, where each one writes a row of `global:main`, get a warning. */
const MANY_SHARDS = 10_000;

/**
 * One pass over the snapshot (docs/design/import-at-scale.md §2). Each document goes through the pipeline, in the order of the tables, and
 * is compared with where earlier runs sent it. One that is somewhere else throws, or is named (`--fresh`). Those that are not known to be
 * sent, of the tables that this run sends, are in the plan when it returns. A dry run checks them and writes nothing.
 */
async function passOver(x: {
  o: ConvexImportOptions;
  snap: ConvexSnapshot;
  config: ImportConfig;
  manifest: SchemaManifest;
  documentSize: number;
  pipe: Pipeline;
  upload: ReadonlySet<string>;
  sends: string[];
  files: ImportPaths | null;
  from: Opened | null;
  tableOfId: (id: string) => string | undefined;
  print: string;
  mine: (shard: string) => boolean;
  /** Plans whose place this one's takes. */
  replaces: string[];
  log: (l: string) => void;
  recordInvalid: (table: string, shard: string | null, id: string | null, message: string) => void;
}): Promise<Pass> {
  const { o, snap, manifest, pipe, files, from, log, mine } = x;
  const [dry, fresh] = [!!o.dryRun, !!o.fresh];
  const places = from?.places ?? null;
  const known: Known = fresh ? new Map() : (from?.known ?? new Map());
  const again = new Set<string>(dry || fresh ? [] : from?.state?.again);
  const id = randomBytes(6).toString("hex");
  const dir = dry || !files ? null : files.plan(id);
  const out: Pass = { tables: {}, warnings: [], refs: new Map(), plan: null, digest: "", routes: {} };
  const digest = new PlanDigest();
  const bytes = x.sends.reduce((n, t) => n + snap.tables.get(t)!.size, 0);
  const writer = dir === null ? null : new PlanWriter(dir, partsFor(bytes, o.partBytes));
  let planned: SentRecord | null = null;
  let next: SentRecord | null = null;
  try {
    if (dir !== null) {
      const { bavail, bsize } = statfsSync(dir);
      const takes = (1.4 * bytes) / (o.partition?.n ?? 1);
      if (!known.size && bavail * bsize < takes) log(`warning: the plan of this import takes about ${gb(takes)} in ${files!.dir}, and the disk has ${gb(bavail * bsize)} left`);
      planned = SentRecord.create(join(dir, "places.jsonl"), true);
      if (fresh && places) next = SentRecord.create(join(dir, "sent.jsonl"), true);
    }
    const moves = new Moves(places !== null && fresh, dir === null ? null : files);
    const sizes = new Map<string, number>();
    let said: Set<string> | null = null;
    for (const [number, table] of pipe.order.entries()) {
      const tr = (out.tables[table] = { read: 0, valid: 0, invalid: 0, skipped: 0, orphans: 0, ...(o.partition ? { elsewhere: 0 } : {}), shards: {} as Record<string, number> });
      const { manifest: tm, files: filesShape } = importShapes(manifest, table);
      const sending = !dry && x.upload.has(table);
      const extra = indexBytes(tm);
      const place = dry && !fresh ? undefined : places?.reader(table);
      const has = known.get(table);
      const resend = sending && again.size > 0 && shapeHasBlobs(tm.document);
      let entries = 0;
      const to = new PlanDigest();
      const invalid = (doc: ImportDoc, shard: string, message: string) => {
        tr.invalid++;
        const docId = typeof doc._id === "string" ? doc._id : null;
        // (Each pass finds it again: once in the file is enough.)
        said ??= dry || fresh || !files || !existsSync(files.invalid) ? new Set() : new Set(readFileSync(files.invalid, "utf8").split("\n"));
        if (!said.has(JSON.stringify({ table, shard, id: docId, message }))) x.recordInvalid(table, shard, docId, message);
      };
      let line = 0;
      for await (const text of snap.zip.lines(snap.tables.get(table)!)) {
        line++;
        const { doc, shard, why } = pipe.route(table, JSON.parse(text) as Record<string, unknown>);
        tr.read++;
        const was = place?.(line);
        if (was) {
          const elsewhere = moves.see(table, String(doc._id), shard, was);
          next?.add(table, line, [shard && mine(shard) ? shard : null, ...elsewhere]);
        }
        if (!shard) {
          if (why === "orphan") tr.orphans++;
          else tr.skipped++;
          if (sending) planned?.add(table, line, [null]);
          continue;
        }
        to.add(table, String(doc._id), shard);
        for (const f of collectFiles(filesShape, doc)) {
          let s = out.refs.get(f);
          if (!s) out.refs.set(f, (s = new Set()));
          s.add(shard);
        }
        if (!mine(shard)) {
          tr.elsewhere!++;
          if (sending) planned?.add(table, line, [null]);
          continue;
        }
        tr.shards[shard] = (tr.shards[shard] ?? 0) + 1;
        if (!dry && !sending) continue;
        const sent = has?.has(line) === true;
        if (sent && !(resend && again.has(shard))) {
          planned?.add(table, line, [null]);
          continue;
        }
        const taken = takeBodies(manifest, table, doc);
        if (typeof taken === "string") {
          if (!sent) {
            if (o.strict && !dry) throw new Error(`invalid document ${String(doc._id)} for ${table}: ${taken}`);
            invalid(doc, shard, taken);
          }
          planned?.add(table, line, [null]);
          continue;
        }
        if (dry) {
          // The shard's own check (`checkImportDoc`): what it would refuse is reported as invalid here.
          const c = checkImportDoc(table, tm, taken.doc, { tableOfId: x.tableOfId, documentSize: x.documentSize, shard });
          if (typeof c === "string") invalid(doc, shard, c);
          else tr.valid++;
          continue;
        }
        // Sent before: its bodies alone. The app may have changed the document since.
        if (sent && !taken.bodies.length) {
          planned?.add(table, line, [null]);
          continue;
        }
        const json = sent ? "" : encodeJson(taken.doc);
        planned!.add(table, line, [shard]);
        writer!.add({ shard, table: number, ct: typeof doc._creationTime === "number" ? doc._creationTime : null, id: String(doc._id), line, json }, taken.bodies);
        sizes.set(shard, (sizes.get(shard) ?? 0) + (json.length && json.length + extra));
        entries++;
      }
      out.routes[table] = to.toString();
      if (x.upload.has(table)) digest.merge(to);
      for (const w of pipe.unsure(table)) {
        out.warnings.push(w);
        log(`warning: ${w}`);
      }
      const all = `${table}: ${tr.read} read, ${tr.skipped} skipped${tr.orphans ? `, ${tr.orphans} without a parent` : ""}${tr.elsewhere ? `, ${tr.elsewhere} of other machines` : ""}`;
      if (dry) log(`${all}, ${tr.valid} valid, ${tr.invalid} invalid, ${Object.keys(tr.shards).length} shard(s)`);
      else if (sending) {
        const none = tr.elsewhere && !Object.keys(tr.shards).length;
        log(entries ? `${all}, ${entries} to send` : none ? `${all}: none is this machine's` : `${table}: already imported (${from?.state?.tables[table]?.imported ?? 0} documents)`);
      }
    }
    pipe.end();
    if (!dry && snap.storage && sendsFiles(o)) {
      const to = await filesDigest(snap, x.config, out.refs);
      out.routes._storage = to.routed.toString();
      digest.merge(to.all);
    }
    out.digest = digest.toString();
    out.left = moves.end(pipe, places, next, log);
    for (const [shard, n] of [...sizes].filter(([, n]) => n > (o.largeShard ?? LARGE_SHARD)).sort((a, b) => b[1] - a[1]).slice(0, 10)) {
      const w = `${shard} gets about ${gb(n)} of documents with their indexes, and a shard holds 10 GB in all: let \`route\` give its documents to more shards, or leave some out`;
      out.warnings.push(w);
      log(`warning: ${w}`);
    }
    if (dir === null) return out;
    const parts = writer!.finish();
    if (parts.some((y) => y.docs) || next) {
      planned!.sync();
      next?.sync();
      const refs = writeRefs(dir, out.refs);
      const where = (await hashFile(join(dir, "places.jsonl")))!;
      const pass = Object.fromEntries(Object.entries(out.tables).map(([t, { valid: _v, ...y }]) => [t, y]));
      endPlan(dir, { id, made: new Date().toISOString(), print: printOf(x.print, manifest), tables: pipe.order, sends: x.sends, parts, pass, warnings: out.warnings, refs, places: where, digest: out.digest, routes: out.routes, ...(x.replaces.length ? { replaces: x.replaces } : {}) } satisfies PlanMeta);
      out.plan = { id, dir, shards: sizes.size };
    }
    return out;
  } finally {
    planned?.close();
    next?.close();
    if (dir !== null && !out.plan) rmSync(dir, { recursive: true, force: true });
  }
}

const gb = (n: number) => `${(n / 1e9).toFixed(1)} GB`;

/** The import goes on with what `found` planned: the state file names it from here on. Nothing was sent of it yet. */
async function startPlan(at: ImportPaths, was: Opened, found: Pass, url: string, fresh: boolean): Promise<void> {
  const first = !was.state;
  // (`--fresh`: by the `route` of now, also for a table that it does not send. Every file goes again, whenever they do.)
  const routes = Object.entries(was.state?.routes ?? {}).flatMap(([t, d]) => (t in found.routes || t !== "_storage" ? [[t, found.routes[t] ?? d]] : []));
  if (first || fresh) was.state = { version: 2, zip: at.zip, url, tables: {}, files: { line: 0, done: false, imported: 0 }, open: was.state?.open ?? [], ...(was.state?.sent ? { sent: true } : {}), ...(routes.length ? { routes: Object.fromEntries(routes) as Record<string, string> } : {}), ...(found.left ? { left: found.left } : {}) };
  const state = was.state!;
  if (!was.places) closeSync(openSync(at.sent, "a"));
  if (found.plan) {
    was.live = LivePlan.create(found.plan.dir, readPlan<PlanMeta>(found.plan.dir)!);
    syncFolder(found.plan.dir);
    state.plan = found.plan.id;
  }
  if (fresh) {
    syncFile(`${at.invalid}.tmp`);
    state.swap = true;
  }
  saveState(at, state);
  if (!fresh) return;
  swapInvalid(at);
  delete state.swap;
  // (A plan that could not be read, and what was known before.)
  for (const x of at.ids()) if (x.plan ? x.id !== state.plan : at.known(x.id) !== state.known) rmSync(x.path, { recursive: true, force: true });
  [was.known, was.unread] = [new Map(), false];
  // (The new record takes the place of the old one after the state does: a stop in between leaves one that this `route` differs from.)
  const next = found.plan && join(found.plan.dir, "sent.jsonl");
  if (next && existsSync(next)) {
    was.places?.close();
    renameSync(next, at.sent);
    // (Where it is now, first: a power cut in between may leave it in both, and never in none.)
    syncFolder(at.dir);
    syncFolder(found.plan!.dir);
    was.places = await SentRecord.open(at.sent);
  }
}

const NAMED = 5;
const where = (shard: string | null) => (shard === null ? "no shard" : JSON.stringify(shard));
const some = (all: string[]) => `${all.slice(0, 20).join(", ")}${all.length > 20 ? `, and ${all.length - 20} more` : ""}`;

/**
 * The documents that `route` gives another shard than the one an earlier run sent them to. They stop the run before anything is sent; with
 * `--fresh`, how many they are is said instead, and a file names each. (A dry run writes none.)
 */
class Moves {
  private readonly fresh: boolean;
  private readonly path: string | null = null;
  private readonly named: string[] = [];
  private readonly counts = new Map<string, Map<string, number>>();
  private documents = 0;
  private text = "";
  constructor(fresh: boolean, at: ImportPaths | null) {
    this.fresh = fresh;
    if (!fresh || !at) return;
    let n = 1;
    while (existsSync(at.moved(n))) n++;
    this.path = at.moved(n);
  }

  /** A document that goes to `to` now. The other shards that may have it. */
  see(table: string, id: string, to: string | null, was: Place): string[] {
    const from = [...new Set(was)].filter((s): s is string => s !== null && s !== to);
    if (!this.fresh) {
      // (With no shard then, it is in none for being there: it is new.)
      if (was[0] !== null && was[0] !== to && this.documents++ < NAMED) this.named.push(`${table} ${id}: ${where(was[0])}, now ${where(to)}`);
      return from;
    }
    if (!from.length) return from;
    this.documents++;
    this.text += `${JSON.stringify({ table, id, to, from })}\n`;
    if (this.text.length > 1_000_000) this.write();
    let c = this.counts.get(table);
    if (!c) this.counts.set(table, (c = new Map()));
    for (const s of from) c.set(s, (c.get(s) ?? 0) + 1);
    return from;
  }

  private write(): void {
    // (On disk before the state that says it is there.)
    if (this.path && this.text) appendFileSync(this.path, this.text, { flush: true });
    this.text = "";
  }

  /** `next` gets the places of the tables that are not imported now. */
  end(pipe: Pipeline, old: Places | null, next: SentRecord | null, log: (l: string) => void): Left | undefined {
    const n = this.documents;
    if (!this.fresh) {
      if (!n) return undefined;
      throw new Error(
        `\`route\` (or \`transform\`) in ember/import.config.ts has changed since this import began: ${n} document(s) that it recorded have another shard now (${this.named.join("; ")}${n > NAMED ? "; ..." : ""}). Nothing was sent. ` +
          `Put the earlier one back to go on, or run it with --fresh: every document is then sent to the shard that it has now, over what the app changed there, and the copies in the old shards stay, named in a file. For an environment that nobody uses yet, a new, empty one is the clean way`,
      );
    }
    this.write();
    for (const [table, from] of this.counts) log(`${table}: \`route\` no longer names a shard that earlier runs sent documents to (${some([...from].map(([s, c]) => `${s}: ${c}`))})`);
    for (const t of old?.tables() ?? []) {
      if (pipe.order.includes(t)) continue;
      const place = old!.reader(t);
      for (let line = 1; next && line <= old!.end(t); line++) {
        const was = place(line);
        if (was) next.add(t, line, was);
      }
      log(`warning: ${t}: the table is not imported now, and what earlier runs sent of it (${old!.end(t)} line(s) read) stays where it is`);
    }
    if (!n) return undefined;
    log(`warning: --fresh sends these ${n} document(s) to the shards that they have now, and deletes none: the old copies stay. What the app changed or created in the old shards is not in the new ones`);
    if (!this.path) return undefined;
    log(`they are named in ${this.path}`);
    return { documents: n, shards: [...new Set([...this.counts.values()].flatMap((c) => [...c.keys()]))].sort(), file: this.path };
  }
}

/** Says that this environment has an import that this run cannot compare with: a run is known again by its file's path, size and time alone. */
function warnOfOthers(files: ImportPaths, url: string, log: (l: string) => void): void {
  for (const f of readdirSync(files.dir)) {
    const key = /^(convex-[0-9a-f]{16}(?:-\d+of\d+)?)\.(json|sent\.jsonl)$/.exec(f);
    const state = key && join(files.dir, `${key[1]}.json`);
    if (!state || key[1]!.startsWith(files.whole)) continue;
    if (key[2] === "json") {
      let other: Partial<ImportState> = {};
      try {
        other = JSON.parse(readFileSync(state, "utf8")) as typeof other;
      } catch {}
      if (other.url === url && hasSent(files.dir, key[1]!, other)) log(`warning: ${other.zip?.path ?? "another file"} was imported into this environment before (${state}), and it is another file than this one, or was changed since. ${CANNOT_TELL}`);
    } else if (!existsSync(state) && statSync(join(files.dir, f)).size) log(`warning: ${join(files.dir, f)} is the record of an import whose state file is gone. If it was into this environment: ${CANNOT_TELL[0]!.toLowerCase()}${CANNOT_TELL.slice(1)}`);
  }
}

const leftText = (l: Left): string =>
  `earlier runs sent ${l.documents} document(s) to ${l.shards.length} shard(s) that \`route\` no longer names for them (${some(l.shards)}). They are still there, but for any that the shard refused then: one that has another shard now is in two. ` +
  `${l.file} names each, with its shards. The import deletes none. For an environment that nobody uses yet, import into a new, empty one; else delete them there with a mutation of the app, once you know that the app needs nothing of them`;


// ------------------------------------------------------------------------------------------------ verify

export type VerifyMismatch = { table: string; shard: string; expected: { count: number; sum: string }; actual: { count: number; sum: string } };

export interface VerifyReport {
  ok: boolean;
  compared: number;
  mismatches: VerifyMismatch[];
  /** Snapshot notes (e.g. a storage entry whose declared sha256 is not its bytes': the import stored the bytes'). */
  warnings: string[];
}

/** `DocSetHash.add`, with Node's own SHA-256: a verify hashes every document of the snapshot, and the engine's takes three times as long. */
export const addDoc = (h: DocSetHash, doc: Record<string, unknown>): void => h.addDigest(hash("sha256", encodeJsonStable(doc), "buffer"));

/** Files of a snapshot that are read at the same time. */
const FILES_AT_ONCE = 16;

/** `f` of each item, up to `n` at once, in the order of the items. */
export async function* inOrder<T, R>(items: AsyncIterable<T>, n: number, f: (x: T) => Promise<R>): AsyncGenerator<R> {
  const under: Array<Promise<R>> = [];
  try {
    for await (const x of items) {
      const p = f(x);
      // (One that fails before its turn is heard at its turn.)
      p.catch(() => {});
      under.push(p);
      if (under.length >= n) yield await under.shift()!;
    }
    while (under.length) yield await under.shift()!;
  } finally {
    // (After an error of one, nobody waits for the others.)
    await Promise.allSettled(under);
  }
}

/** Recomputes what the import sends and compares, per table and shard, counts and the order-independent hash. */
export async function verifyConvex(o: { project: Project; zip: string; target: ImportTarget; only?: string[]; concurrency?: number; log?: (l: string) => void }): Promise<VerifyReport> {
  const log = o.log ?? (() => {});
  const { manifest, config, documentSize } = await loadImport(o.project);
  const snap = await openConvexSnapshot(o.zip);
  try {
    const p = plan(snap, manifest, config);
    const prefixes = new Map(Object.entries(manifest.tables).map(([n, t]) => [t.idPrefix, n]));
    const tableOfId = (id: string) => {
      const e = parseId(id);
      if (e) return prefixes.get(e.prefix);
      const n = convexTableNumber(id);
      return n === undefined ? undefined : p.foreignIds.convex?.[String(n)];
    };
    const pipe = makePipeline(manifest, config, p.tables, undefined, tableOfId);
    const only = o.only?.length ? new Set(o.only) : null;
    const expected = new Map<string, DocSetHash>();
    const key = (t: string, s: string) => `${t}\u0000${s}`;
    const shards = new Set<string>();
    const refs = new Map<string, Set<string>>();
    for (const table of pipe.order) {
      const { manifest: tm, files: filesShape } = importShapes(manifest, table);
      for await (const text of snap.zip.lines(snap.tables.get(table)!)) {
        const r = pipe.route(table, JSON.parse(text) as Record<string, unknown>);
        if (!r.shard) continue;
        // What the shard refused is not expected there (the import reported it as invalid).
        const taken = takeBodies(manifest, table, r.doc);
        const doc = typeof taken === "string" ? taken : checkImportDoc(table, tm, taken.doc, { tableOfId, documentSize, shard: r.shard });
        if (typeof doc === "string") continue;
        shards.add(r.shard);
        for (const id of collectFiles(filesShape, r.doc)) {
          let s = refs.get(id);
          if (!s) refs.set(id, (s = new Set()));
          s.add(r.shard);
        }
        if (only && !only.has(table)) continue;
        let h = expected.get(key(table, r.shard));
        if (!h) expected.set(key(table, r.shard), (h = new DocSetHash()));
        addDoc(h, doc);
      }
    }
    const warnings: string[] = [];
    const withStorage = !!snap.storage && snap.blobs.size > 0 && (!only || only.has("_storage"));
    if (withStorage) {
      const read = async (text: string) => {
        const doc = JSON.parse(text) as ImportDoc & { sha256?: unknown; contentType?: unknown };
        const blob = snap.blobs.get(doc._id);
        const targets = blob ? storageTargets(config, refs, doc) : [];
        // As the import: the bytes' hash and length, not what the snapshot declares (a difference is only reported).
        return targets.length ? { doc, targets, ...(await snap.zip.digest(blob!)) } : null;
      };
      for await (const file of inOrder(snap.zip.lines(snap.storage!), FILES_AT_ONCE, read)) {
        if (!file) continue;
        const { doc, targets, sha256: sha, size } = file;
        const given = normalizeSha256(doc.sha256);
        if (given && given !== sha) {
          warnings.push(`_storage ${doc._id}: sha256 in the snapshot (${given}) differs from its bytes (${sha}); the import stored the bytes' hash`);
          log(`warning: ${warnings[warnings.length - 1]}`);
        }
        for (const s of targets) {
          shards.add(s);
          let h = expected.get(key("_storage", s));
          if (!h) expected.set(key("_storage", s), (h = new DocSetHash()));
          addDoc(h, storageDigestDoc({ id: doc._id, sha256: sha, size, contentType: typeof doc.contentType === "string" ? doc.contentType : null }));
        }
      }
    }
    const admin = new AdminClient(o.target, { patienceMs: 300_000 });
    const tables = [...p.tables.filter((t) => !only || only.has(t)), ...(withStorage ? ["_storage"] : [])];
    const mismatches: VerifyMismatch[] = [];
    let compared = 0;
    const several = (await admin.capabilities()).features.includes("import/hash/tables");
    const sorted = [...shards].sort();
    const found = new Map<string, Map<string, DocSetHash>>();
    const window = new Window<{ shard: string; bytes: number; bodyBytes: number }>(o.concurrency ?? 64, async ({ shard }) => {
      // Not a copy: the import writes none, and its rows follow the source's in their own time.
      found.set(shard, await hashTables(admin, shard, tables.filter((t) => !isCopy(manifest, t, shard)), several, (line) => (warnings.push(line), log(`warning: ${line}`))));
    });
    admin.onBusy = () => window.busy();
    for (const shard of sorted) if (!window.over) await window.push({ shard, bytes: 0, bodyBytes: 0 });
    await window.end();
    for (const shard of sorted) {
      for (const [table, got] of found.get(shard)!) {
        const want = expected.get(key(table, shard)) ?? new DocSetHash();
        compared++;
        if (want.count !== got.count || want.sum !== got.sum) {
          mismatches.push({ table, shard, expected: { count: want.count, sum: want.sum }, actual: { count: got.count, sum: got.sum } });
          log(`MISMATCH ${table} @ ${shard}: snapshot ${want.count} documents, shard ${got.count}${want.count === got.count ? " (same count, different content)" : ""}`);
        }
      }
    }
    log(mismatches.length ? `${mismatches.length} of ${compared} (table, shard) pairs differ` : `ok: ${compared} (table, shard) pairs match`);
    return { ok: mismatches.length === 0, compared, mismatches, warnings };
  } finally {
    await snap.zip.close();
  }
}
