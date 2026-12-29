// `ember import convex <snapshot.zip>` and `ember import verify convex <snapshot.zip>` (PLAN §22 L4, contracts.md
// "Importing from Convex"). The snapshot ZIP is streamed (never loaded whole): one JSON Lines entry per table
// (`<table>/documents.jsonl`), `_tables/documents.jsonl` (table numbers), `_storage/documents.jsonl` plus one entry
// per stored file (`_storage/<id>`). Every document goes through the same pipeline on every run: Convex JSON →
// Ember values (by the table's schema), `transform`, routing (`route`, or the parent's shard for `via` tables). The
// import uploads the routed documents in batches to the shards (admin endpoints `import/*`), checkpointing a line
// per table in a local state file; a later run resumes from it (routes of the lines already sent are recomputed by
// reading them again, without uploading). Where each document was sent is recorded too (import-record.ts): a run whose
// `route` gives one another shard stops, and one with `--fresh` names the copies that stay behind. Verify recomputes the same documents and compares counts and an
// order-independent hash per table and shard with what each shard holds.

import { createHash } from "node:crypto";
import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { base64ToBytes, decodeJson, encodeJson, validate, type ObjectShape, type Shape } from "@freecorps/ember-values";
import {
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
  type ImportFinishResult,
  type ImportConfig,
  type ImportDoc,
  type SchemaManifest,
} from "@freecorps/ember-server";
import { loadProjectCode } from "./build.ts";
import type { Project } from "./config.ts";
import { SentRecord, type Place } from "./import-record.ts";
import { onlyRun, replaceFile, syncFolder } from "./import-files.ts";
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
  /** Lines between checkpoints (default 5000). */
  checkpointEvery?: number;
  /** Tests: stop (as a crash would) after this many uploaded batches. */
  stopAfterBatches?: number;
}

export type TableReport = {
  read: number;
  imported: number;
  invalid: number;
  /** `route` returned null (or `transform` did). */
  skipped: number;
  /** `via` child whose parent was skipped or missing. */
  orphans: number;
  shards: Record<string, number>;
};

export interface ConvexImportReport {
  dryRun: boolean;
  tables: Record<string, TableReport>;
  files: { entries: number; imported: number; skipped: number; missingBytes: number; shaMismatch: number; uploads: number };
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
  parentShard: Map<string, Map<string, string | null>>;
  route(table: string, raw: Record<string, unknown>): Routed;
  /** What to warn about the rows routed so far whose variant the source does not tell (`convertRow`): field and count. */
  unsure(table: string): string[];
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
  const parentShard = new Map<string, Map<string, string | null>>([...parents].map((p) => [p, new Map()]));
  const unsure = new Map<string, Map<string, number>>();
  return {
    order,
    parents,
    parentShard,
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

export async function loadImport(project: Project): Promise<{ manifest: SchemaManifest; config: ImportConfig; documentSize: number }> {
  const loaded = await loadProjectCode(project);
  const manifest = (loaded.schema as { manifest?: SchemaManifest } | undefined)?.manifest;
  if (!manifest) throw new Error("ember/schema.ts must export default defineSchema({...})");
  if (!loaded.importConfig) throw new Error("ember import needs ember/import.config.ts: export default defineImport({ route(table, doc) { ... } })");
  if (!isImportConfig(loaded.importConfig)) throw new Error("ember/import.config.ts must `export default defineImport({...})` (from @freecorps/ember-server)");
  // The shard's document limit (`defineApp({ limits })`, else the default): the same check runs here and there.
  const limits = (loaded.app as { limits?: { documentSize?: unknown } } | undefined)?.limits;
  const documentSize = typeof limits?.documentSize === "number" ? limits.documentSize : DEFAULT_LIMITS.documentSize;
  return { manifest, config: loaded.importConfig, documentSize };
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
  constructor(t: ImportTarget) {
    this.base = checkCredentialUrl(t.url);
    this.t = t;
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
    return apiUrl(this.base, path);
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
      const err = Object.assign(new Error(`${method} ${url.pathname}: ${res.status} ${json.error?.code ?? ""} ${json.error?.message ?? text.slice(0, 300)}`.trim()), { status: res.status, code: json.error?.code });
      throw err;
    });
  }

  /** `read` of the answer, asked up to four times: again when there was none, or a 5xx. */
  private async repeated<T>(url: URL, init: RequestInit, read: (res: Response) => Promise<T>): Promise<T> {
    for (let attempt = 1; ; attempt++) {
      try {
        const res = await directFetch(this.t.fetch)(url, { ...init, headers: { authorization: `Bearer ${this.t.adminToken}`, ...init.headers } });
        return await read(res);
      } catch (e) {
        const { status } = e as { status?: number };
        if (attempt === 4 || (status !== undefined && status < 500)) throw e;
      }
      await new Promise((r) => setTimeout(r, 250 * 2 ** attempt));
    }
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
const someIds = (ids: readonly string[], count = ids.length) => `${ids.slice(0, 5).map((x) => JSON.stringify(x.slice(0, 100))).join(", ")}${count > Math.min(5, ids.length) ? ", ..." : ""}`;

/**
 * `import/finish`, and what it says of files and bodies that documents name and the shard does not have: the collector took them, or
 * they never came. The documents are written all the same, so nothing else would tell. An older runtime does not say it.
 */
export async function finishImport(admin: AdminClient, shard: string): Promise<string | null> {
  const { missingFiles: f } = await admin.call<Partial<ImportFinishResult>>("POST", "/api/_ember/import/finish", { shard });
  if (!f?.count) return null;
  return `${shard}: its documents name ${f.count} file(s) or v.blob() bodies that this shard does not have (${someIds(f.ids, f.count)}): import again from a snapshot or an export that has their bytes`;
}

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

// ------------------------------------------------------------------------------------------------ state

type Left = { documents: number; shards: string[]; file: string };
type ImportState = {
  version: 1;
  zip: { path: string; size: number; mtimeMs: number };
  url: string;
  tables: Record<string, { line: number; done: boolean; imported: number; invalid: number }>;
  files: { line: number; done: boolean; imported: number };
  /** Shards that got `import/begin` (the foreign-id map). */
  begun: string[];
  /** `${shard} ${table}` pairs begun (pinned classic): only tables that get documents in that shard. */
  prepared?: string[];
  finished: string[];
  /** Shards whose documents name files or bodies that they do not have: the next run sends those again, and no document that it has sent. */
  again?: string[];
  /** The documents that earlier runs sent to shards that `route` no longer names. `file` names them. */
  left?: Left | undefined;
};

function stateFiles(project: Project, zip: string, url: string) {
  const st = statSync(zip);
  const key = createHash("sha256").update(`${resolve(zip)}\n${st.size}\n${st.mtimeMs}\n${url}`).digest("hex").slice(0, 16);
  const dir = join(project.stateDir, "import");
  const at = (what: string) => join(dir, `convex-${key}.${what}`);
  return { dir, lock: join(dir, `convex-${key}`), state: at("json"), invalid: at("invalid.jsonl"), sent: at("sent.jsonl"), moved: (n: number) => at(`moved-${n}.jsonl`), zip: { path: resolve(zip), size: st.size, mtimeMs: st.mtimeMs } };
}

// ------------------------------------------------------------------------------------------------ import

const emptyTable = (): TableReport => ({ read: 0, imported: 0, invalid: 0, skipped: 0, orphans: 0, shards: {} });

export async function importConvex(o: ConvexImportOptions): Promise<ConvexImportReport> {
  const log = o.log ?? (() => {});
  if (!o.dryRun && !o.target) throw new Error("ember import convex: no target (pass --env or --url, or --dry-run)");
  const { manifest, config, documentSize } = await loadImport(o.project);
  const snap = await openConvexSnapshot(o.zip);
  let record: SentRecord | null = null;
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
    const pipe = makePipeline(manifest, config, p.tables, undefined, tableOfId);
    const report: ConvexImportReport = {
      dryRun: !!o.dryRun,
      tables: Object.fromEntries(p.tables.map((t) => [t, emptyTable()])),
      files: { entries: 0, imported: 0, skipped: 0, missingBytes: 0, shaMismatch: 0, uploads: 0 },
      warnings,
      invalid: [],
      shards: [],
      foreignIds: p.foreignIds,
      stateFile: null,
      invalidFile: null,
    };
    const admin = o.target ? new AdminClient(o.target) : null;
    const files = o.target ? stateFiles(o.project, o.zip, o.target.url) : null;
    let state: ImportState | null = null;
    /** Whole or not at all: neither a stop nor a power cut leaves half of it. */
    const save = () => {
      if (!state || !files) return;
      replaceFile(files.state, JSON.stringify(state, null, 2));
    };
    if (files && !o.dryRun) {
      mkdirSync(files.dir, { recursive: true });
      release = onlyRun(files.lock, `this import (${resolve(o.zip)} into ${o.target!.url})`);
      warnOfOthers(files, o.target!.url, log);
      const old = existsSync(files.state) ? (JSON.parse(readFileSync(files.state, "utf8")) as ImportState) : null;
      if (!old && existsSync(files.sent)) {
        const aside = `${files.sent}.${Date.now()}.old`;
        renameSync(files.sent, aside);
        log(`warning: the state file of an earlier run of this import is gone, but not its record of where it sent each document. ${CANNOT_TELL}. The record is kept: ${aside}`);
      }
      const known = old && existsSync(files.sent) ? (record = await SentRecord.open(files.sent)) : null;
      if (old && (known ? Object.entries(old.tables).some(([t, x]) => !known.covers(t, x.line)) : old.begun.length)) {
        log(`warning: an earlier run of this import left no whole record of where it sent its documents (an older ember did it, or the file is gone). ${CANNOT_TELL}`);
      }
      const route = () => makePipeline(manifest, config, p.tables, undefined, tableOfId);
      if (old && !o.fresh) {
        state = old;
        const at = (k: string) => ({ shard: k.slice(0, k.lastIndexOf(" ")), table: k.slice(k.lastIndexOf(" ") + 1) });
        refuseCopies(manifest, (state.prepared ?? []).map(at));
        if (known) await refuseMoved(snap, route(), known);
        else record = SentRecord.create(files.sent);
        log(`resuming the import recorded in ${files.state} (--fresh starts over)`);
      } else {
        rmSync(files.invalid, { force: true });
        state = { version: 1, zip: files.zip, url: o.target!.url, tables: {}, files: { line: 0, done: false, imported: 0 }, begun: [], prepared: [], finished: [] };
        // (The new record takes the place of the old one after the state does: a stop in between leaves one that this `route` differs from.)
        const next = SentRecord.create(known ? `${files.sent}.tmp` : files.sent);
        record = next;
        if (known) {
          let n = 1;
          while (existsSync(files.moved(n))) n++;
          state.left = await planMoves(snap, route(), known, log, next, files.moved(n)).finally(() => known.close());
        }
        save();
        if (known) renameSync(`${files.sent}.tmp`, files.sent);
      }
      syncFolder(files.dir);
      report.stateFile = files.state;
      report.invalidFile = files.invalid;
      if (state.left) report.movedFile = state.left.file;
    } else if (files && o.fresh && existsSync(files.sent)) {
      record = await SentRecord.open(files.sent, true);
      await planMoves(snap, makePipeline(manifest, config, p.tables, undefined, tableOfId), record, log);
    }
    const shards = new Set<string>(state?.begun ?? []);
    const begun = new Set<string>(state?.begun ?? []);
    const prepared = new Set<string>(state?.prepared ?? []);
    const refs = new Map<string, Set<string>>();
    /** (As the run began: a shard that gets its first documents now gets their bodies with them.) */
    const again = new Set<string>(o.dryRun ? [] : state?.again);
    const upload = new Set(p.tables.filter((t) => !only || only.has(t)));
    let batches = 0;
    const stop = () => o.stopAfterBatches !== undefined && batches >= o.stopAfterBatches;

    // Before every write to a shard: the foreign-id map once per shard, and only the tables that get documents there
    // are pinned classic (a rebuild each, for good). A shard finished by an earlier run (`--only`) is finished again.
    const begin = async (shard: string, table?: string) => {
      if (state?.finished.includes(shard)) {
        state.finished = state.finished.filter((s) => s !== shard);
        save();
      }
      const k = table === undefined ? null : `${shard} ${table}`;
      if (begun.has(shard) && (k === null || prepared.has(k))) return;
      await admin!.call("POST", "/api/_ember/import/begin", { shard, foreignIds: p.foreignIds, tables: table === undefined ? [] : [table], blobs: true });
      begun.add(shard);
      if (k !== null) prepared.add(k);
      if (state) {
        state.begun = [...begun].sort();
        state.prepared = [...prepared].sort();
      }
      save();
    };
    const recordInvalid = (table: string, shard: string | null, id: string | null, message: string) => {
      if (report.invalid.length < 100) report.invalid.push({ table, id, shard, message });
      if (files && !o.dryRun) appendFileSync(files.invalid, `${JSON.stringify({ table, shard, id, message })}\n`);
    };

    for (const table of pipe.order) {
      const tr = report.tables[table]!;
      const ts = state ? (state.tables[table] ??= { line: 0, done: false, imported: 0, invalid: 0 }) : null;
      const { manifest: tm, files: filesShape } = importShapes(manifest, table);
      const sending = upload.has(table) && !o.dryRun;
      // Lines up to the last checkpoint were sent by an earlier run: read again (routes, file references), not sent.
      const resumeAt = ts?.line ?? 0;
      const resend = sending && again.size > 0 && shapeHasBlobs(tm.document);
      tr.imported = ts?.imported ?? 0;
      tr.invalid = ts?.invalid ?? 0;
      if (ts?.done && !resend && !pipe.parents.has(table) && !shapeHasFileFields(tm.document)) {
        log(`${table}: already imported (${ts.imported} documents)`);
        continue;
      }
      const buffers = new Map<string, { docs: string[]; bytes: number; bodies: OutBody[]; bodyBytes: number }>();
      const flush = async (shard: string) => {
        const b = buffers.get(shard);
        if (!b || !b.docs.length) return;
        buffers.delete(shard);
        record!.flush();
        await begin(shard, table);
        // Before the documents that name them.
        await sendBodies(admin!, shard, b.bodies);
        // The documents are wire JSON already: spliced into the body, not re-encoded.
        const body = `{"shard":${JSON.stringify(shard)},"table":${JSON.stringify(table)},${o.strict ? '"strict":true,' : ""}"docs":[${b.docs.join(",")}]}`;
        const res = await admin!.call<{ written: number; invalid: Array<{ index: number; id: string | null; message: string }> }>("POST", "/api/_ember/import/batch", new TextEncoder().encode(body), { "content-type": "application/json" });
        tr.imported += res.written;
        tr.invalid += res.invalid.length;
        for (const x of res.invalid) recordInvalid(table, shard, x.id, x.message);
        batches++;
      };
      const redo = new Map<string, { bodies: OutBody[]; bytes: number }>();
      /** (None: those that wait go.) */
      const resending = async (shard: string, bodies: OutBody[]) => {
        const b = redo.get(shard) ?? { bodies: [], bytes: 0 };
        redo.set(shard, b);
        for (const x of bodies) b.bodies.push(x), (b.bytes += x.size);
        if (!b.bodies.length || (bodies.length && b.bodies.length < 200 && b.bytes < BODY_BUFFER)) return;
        redo.delete(shard);
        await begin(shard);
        await sendBodies(admin!, shard, b.bodies);
      };
      const flushAll = async () => {
        for (const s of [...buffers.keys()]) await flush(s);
        for (const s of [...redo.keys()]) await resending(s, []);
      };
      const checkpoint = (line: number, done: boolean) => {
        if (!ts) return;
        record!.flush();
        Object.assign(ts, { line, done, imported: tr.imported, invalid: tr.invalid });
        save();
      };
      let line = 0;
      let interrupted = false;
      for await (const text of snap.zip.lines(snap.tables.get(table)!)) {
        line++;
        const r = pipe.route(table, JSON.parse(text) as Record<string, unknown>);
        tr.read++;
        if (sending && line > resumeAt && line > record!.end(table)) record!.add(table, line, [r.shard]);
        if (!r.shard) {
          if (r.why === "orphan") tr.orphans++;
          else tr.skipped++;
          continue;
        }
        tr.shards[r.shard] = (tr.shards[r.shard] ?? 0) + 1;
        shards.add(r.shard);
        for (const id of collectFiles(filesShape, r.doc)) {
          let s = refs.get(id);
          if (!s) refs.set(id, (s = new Set()));
          s.add(r.shard);
        }
        const sent = !o.dryRun && (!sending || line <= resumeAt);
        if (sent && !(resend && again.has(r.shard))) continue;
        const taken = takeBodies(manifest, table, r.doc);
        if (sent) {
          // Its bodies alone: the app may have changed the document since.
          if (typeof taken !== "string") await resending(r.shard, taken.bodies);
          continue;
        }
        if (typeof taken === "string") {
          if (o.strict && !o.dryRun) throw new Error(`invalid document ${String(r.doc._id)} for ${table}: ${taken}`);
          tr.invalid++;
          recordInvalid(table, r.shard, typeof r.doc._id === "string" ? r.doc._id : null, taken);
          continue;
        }
        if (o.dryRun) {
          // The shard's own check (`checkImportDoc`): what it would refuse is reported as invalid here.
          const c = checkImportDoc(table, tm, taken.doc, { tableOfId, documentSize, shard: r.shard });
          if (typeof c === "string") {
            tr.invalid++;
            recordInvalid(table, r.shard, typeof r.doc._id === "string" ? r.doc._id : null, c);
          } else tr.imported++;
          continue;
        }
        let b = buffers.get(r.shard);
        if (!b) buffers.set(r.shard, (b = { docs: [], bytes: 0, bodies: [], bodyBytes: 0 }));
        const enc = encodeJson(taken.doc);
        for (const x of taken.bodies) b.bodies.push(x), (b.bodyBytes += x.size);
        b.docs.push(enc);
        b.bytes += enc.length;
        if (b.docs.length >= (o.batchDocs ?? 500) || b.bytes >= (o.batchBytes ?? 1_500_000) || b.bodyBytes >= BODY_BUFFER) await flush(r.shard);
        if (stop()) {
          interrupted = true;
          break;
        }
        if (line % (o.checkpointEvery ?? 5000) === 0) {
          await flushAll();
          checkpoint(line, false);
          log(`${table}: ${line} lines read, ${tr.imported} documents imported`);
          if (stop()) {
            interrupted = true;
            break;
          }
        }
      }
      for (const w of pipe.unsure(table)) {
        warnings.push(w);
        log(`warning: ${w}`);
      }
      if (interrupted) {
        // As a crash would leave it: the state file points at the last checkpoint.
        report.interrupted = true;
        report.shards = [...shards].sort();
        return report;
      }
      // Only a table whose documents were sent is done: one only read (`--only`, a dry run) stays where it was.
      if (sending) {
        await flushAll();
        checkpoint(line, true);
      }
      log(`${table}: ${tr.read} read, ${tr.imported} ${o.dryRun ? "valid" : "imported"}, ${tr.invalid} invalid, ${tr.skipped} skipped${tr.orphans ? `, ${tr.orphans} without a parent` : ""}, ${Object.keys(tr.shards).length} shard(s)`);
    }

    await importFiles(o, snap, config, refs, report, shards, state, save, admin, begin, log, again);
    const unlisted = new Map<string, string[]>();
    for (const id of await unlistedFiles(snap, refs)) for (const shard of refs.get(id)!) unlisted.set(shard, unlisted.get(shard) ?? []).get(shard)!.push(id);
    const [dead, here, unknown] = [new Map<string, string[]>(), new Map<string, string[]>(), new Map<string, string[]>()];
    for (const [shard, ids] of [...unlisted].sort(([a], [b]) => (a < b ? -1 : 1))) {
      if (o.dryRun || !admin || !state) {
        unknown.set(shard, ids);
        continue;
      }
      // (Not to a shard that no document was sent to: `--only`.)
      if (!begun.has(shard) || state.finished.includes(shard)) continue;
      const has = await sendDeleted(admin, shard, ids);
      // An older runtime says itself, at its end, what it lacks.
      if (!has) continue;
      const kept = new Set(has);
      if (kept.size) here.set(shard, has);
      if (kept.size < ids.length) dead.set(shard, ids.filter((id) => !kept.has(id)));
    }
    for (const w of [
      unlistedText(dead, ", and their shards do not have them: the documents keep the ids, for which `getUrl` answers null. A file that was deleted in Convex while a document named it looks like this"),
      unlistedText(here, ", but their shards have them, from an earlier import or another source: they stay as they are"),
      unlistedText(unknown, ": the documents keep the ids. A file that was deleted in Convex while a document named it looks like this"),
    ]) {
      if (!w) continue;
      report.warnings.push(w);
      log(`warning: ${w}`);
    }
    report.shards = [...shards].sort();
    if (!o.dryRun && admin && state) {
      const lacking = new Set(state.again);
      for (const shard of [...begun].sort()) {
        if (state.finished.includes(shard)) continue;
        const missing = await finishImport(admin, shard);
        if (missing) {
          report.warnings.push(missing);
          log(`warning: ${missing}`);
          lacking.add(shard);
        } else {
          lacking.delete(shard);
          state.finished.push(shard);
        }
        state.again = [...lacking].sort();
        save();
      }
      if (lacking.size) report.missing = [...lacking].sort();
    }
    if (state?.left) {
      report.warnings.push(leftText(state.left));
      log(`warning: ${leftText(state.left)}`);
    }
    return report;
  } finally {
    (record as SentRecord | null)?.close();
    release();
    await snap.zip.close();
  }
}

/** Each line that `record` has, with its document's shard as `pipe` routes it now. `pipe`: one that has routed nothing. */
async function* recorded(snap: ConvexSnapshot, pipe: Pipeline, record: SentRecord): AsyncGenerator<{ table: string; line: number; id: string; to: string | null; was: Place }> {
  const has = record.tables();
  const last = pipe.order.findLastIndex((t) => has.includes(t));
  for (const table of pipe.order.slice(0, last + 1)) {
    const end = record.end(table);
    // (A parent is read to its end: its children's shards are its own.)
    const all = pipe.parents.has(table);
    if (!end && !all) continue;
    const place = record.reader(table);
    let line = 0;
    for await (const text of snap.zip.lines(snap.tables.get(table)!)) {
      if (++line > end && !all) break;
      const r = pipe.route(table, JSON.parse(text) as Record<string, unknown>);
      const was = place(line);
      if (was) yield { table, line, id: String(r.doc._id), to: r.shard, was };
    }
  }
}

const CANNOT_TELL = "This run cannot tell whether `route` has changed since; if it has, documents may be in two shards when it ends";

/** Says that this environment has an import that this run cannot compare with: a run is known again by its file's path, size and time alone. */
function warnOfOthers(files: ReturnType<typeof stateFiles>, url: string, log: (l: string) => void): void {
  for (const f of readdirSync(files.dir)) {
    const key = /^(convex-[0-9a-f]{16})\.(json|sent\.jsonl)$/.exec(f);
    const state = key && join(files.dir, `${key[1]}.json`);
    if (!state || state === files.state) continue;
    if (key[2] === "json") {
      let other: Partial<ImportState> = {};
      try {
        other = JSON.parse(readFileSync(state, "utf8")) as Partial<ImportState>;
      } catch {}
      if (other.url === url && other.begun?.length) log(`warning: ${other.zip?.path ?? "another file"} was imported into this environment before (${state}), and it is another file than this one, or was changed since. ${CANNOT_TELL}`);
    } else if (!existsSync(state)) log(`warning: ${join(files.dir, f)} is the record of an import whose state file is gone. If it was into this environment: ${CANNOT_TELL[0]!.toLowerCase()}${CANNOT_TELL.slice(1)}`);
  }
}

const NAMED = 5;
const where = (shard: string | null) => (shard === null ? "no shard" : JSON.stringify(shard));
const some = (all: string[]) => `${all.slice(0, 20).join(", ")}${all.length > 20 ? `, and ${all.length - 20} more` : ""}`;

/** Refuses a run whose `route` gives a document another shard than the one an earlier run sent it to. Before anything is sent. */
async function refuseMoved(snap: ConvexSnapshot, pipe: Pipeline, record: SentRecord): Promise<void> {
  let n = 0;
  const named: string[] = [];
  for await (const { table, id, to, was } of recorded(snap, pipe, record)) {
    if (was[0] === to) continue;
    if (n++ < NAMED) named.push(`${table} ${id}: ${where(was[0])}, now ${where(to)}`);
  }
  if (!n) return;
  throw new Error(
    `\`route\` (or \`transform\`) in ember/import.config.ts has changed since this import began: ${n} document(s) that it recorded have another shard now (${named.join("; ")}${n > NAMED ? "; ..." : ""}). Nothing was sent. ` +
      `Put the earlier one back to go on, or run it with --fresh: every document is then sent to the shard that it has now, over what the app changed there, and the copies in the old shards stay, named in a file. For an environment that nobody uses yet, a new, empty one is the clean way`,
  );
}

/**
 * The documents of `old` that a `--fresh` leaves in a shard which `route` no longer names: how many they are is said, before anything is
 * sent, and `path` names each. `record` gets the new shard of every document of `old`, and those that it was sent to before. (`--dry-run` has neither.)
 */
async function planMoves(snap: ConvexSnapshot, pipe: Pipeline, old: SentRecord, log: (l: string) => void, record?: SentRecord, path?: string): Promise<Left | undefined> {
  const counts = new Map<string, Map<string, number>>();
  let documents = 0;
  let out = "";
  const write = () => {
    // (On disk before the state that says it is there.)
    if (path && out) appendFileSync(path, out, { flush: true });
    out = "";
  };
  for await (const { table, line, id, to, was } of recorded(snap, pipe, old)) {
    const from = [...new Set(was)].filter((s): s is string => s !== null && s !== to);
    record?.add(table, line, [to, ...from]);
    if (!from.length) continue;
    documents++;
    out += `${JSON.stringify({ table, id, to, from })}\n`;
    if (out.length > 1_000_000) write();
    let c = counts.get(table);
    if (!c) counts.set(table, (c = new Map()));
    for (const s of from) c.set(s, (c.get(s) ?? 0) + 1);
  }
  write();
  for (const [table, from] of counts) log(`${table}: \`route\` no longer names a shard that earlier runs sent documents to (${some([...from].map(([s, n]) => `${s}: ${n}`))})`);
  for (const t of old.tables()) {
    if (pipe.order.includes(t)) continue;
    const place = old.reader(t);
    for (let line = 1; record && line <= old.end(t); line++) {
      const was = place(line);
      if (was) record.add(t, line, was);
    }
    log(`warning: ${t}: the table is not imported now, and what earlier runs sent of it (${old.end(t)} line(s) read) stays where it is`);
  }
  record?.flush();
  if (!documents) return undefined;
  log(`warning: --fresh sends these ${documents} document(s) to the shards that they have now, and deletes none: the old copies stay. What the app changed or created in the old shards is not in the new ones`);
  if (!path) return undefined;
  log(`they are named in ${path}`);
  return { documents, shards: [...new Set([...counts.values()].flatMap((c) => [...c.keys()]))].sort(), file: path };
}

const leftText = (l: Left): string =>
  `earlier runs sent ${l.documents} document(s) to ${l.shards.length} shard(s) that \`route\` no longer names for them (${some(l.shards)}). They are still there, but for any that the shard refused then: one that has another shard now is in two. ` +
  `${l.file} names each, with its shards. The import deletes none. For an environment that nobody uses yet, import into a new, empty one; else delete them there with a mutation of the app, once you know that the app needs nothing of them`;

function shapeHasFileFields(shape: Shape): boolean {
  return collectFilesShapes(shape);
}

function collectFilesShapes(shape: Shape): boolean {
  switch (shape.kind) {
    case "file":
      return true;
    case "object":
      return Object.values(shape.fields).some((f) => collectFilesShapes(f.shape));
    case "array":
      return collectFilesShapes(shape.item);
    case "record":
      return collectFilesShapes(shape.value);
    case "union":
      return shape.members.some(collectFilesShapes);
    default:
      return false;
  }
}

/** Where each storage entry goes: the shards whose documents reference it, else `route("_storage", doc)`. */
function storageTargets(config: ImportConfig, refs: Map<string, Set<string>>, doc: ImportDoc): string[] {
  const r = refs.get(doc._id);
  if (r?.size) return [...r].sort();
  const s = config.route("_storage", doc);
  if (s && !SHARD_RE.test(s)) throw new Error(`import.config route: _storage ${doc._id} → ${JSON.stringify(s)} is not a shard name (kind:key)`);
  return s ? [s] : [];
}

/** What the documents name and the snapshot's list of files does not have. Without a list nobody knows. */
async function unlistedFiles(snap: ConvexSnapshot, refs: ReadonlyMap<string, unknown>): Promise<Set<string>> {
  const ids = new Set(snap.storage ? refs.keys() : []);
  if (ids.size) for await (const text of snap.zip.lines(snap.storage!)) ids.delete((JSON.parse(text) as ImportDoc)._id);
  return ids;
}

/** Files that `unlistedFiles` found, in words: by shard, the first few of each. */
function unlistedText(of: ReadonlyMap<string, readonly string[]>, then: string): string | null {
  if (!of.size) return null;
  const some = [...of].slice(0, 10).map(([shard, ids]) => `${shard}: ${someIds(ids)}`);
  return `${new Set([...of.values()].flat()).size} file(s) that documents name are not in the snapshot's list of files (_storage)${then} (${some.join("; ")}${of.size > some.length ? "; ..." : ""})`;
}

async function importFiles(
  o: ConvexImportOptions,
  snap: ConvexSnapshot,
  config: ImportConfig,
  refs: Map<string, Set<string>>,
  report: ConvexImportReport,
  shards: Set<string>,
  state: ImportState | null,
  save: () => void,
  admin: AdminClient | null,
  begin: (shard: string) => Promise<void>,
  log: (l: string) => void,
  again: ReadonlySet<string>,
): Promise<void> {
  if (!snap.storage || (o.only?.length && !o.only.includes("_storage"))) return;
  const f = report.files;
  // The lines of an earlier run, whose files go again to the shards that lack some.
  const sentTo = state?.files.line ?? 0;
  if (state?.files.done && !again.size) {
    f.imported = state.files.imported;
    log(`_storage: already imported (${f.imported} files)`);
    return;
  }
  const rows = new Map<string, Array<{ id: string; sha256: string; size: number; contentType: string | null; createdAt: number }>>();
  const flush = async (shard: string) => {
    const list = rows.get(shard);
    if (!list?.length || !admin) return;
    rows.delete(shard);
    await begin(shard);
    await admin.call("POST", "/api/_ember/import/files", { shard, rows: list });
  };
  let line = 0;
  let bucketless = false;
  for await (const text of snap.zip.lines(snap.storage)) {
    line++;
    const doc = JSON.parse(text) as ImportDoc & { sha256?: unknown; size?: unknown; contentType?: unknown };
    f.entries++;
    const all = storageTargets(config, refs, doc);
    const sent = state !== null && line <= sentTo;
    const targets = sent ? all.filter((t) => again.has(t)) : all;
    if (!all.length) {
      f.skipped++;
      continue;
    }
    const blob = snap.blobs.get(doc._id);
    if (!blob) {
      f.missingBytes++;
      continue;
    }
    for (const t of all) shards.add(t);
    if (o.dryRun || !admin || bucketless) {
      f.imported++;
      continue;
    }
    if (sent && !targets.length) {
      f.imported++;
      continue;
    }
    const bytes = await snap.zip.bytes(blob);
    const sha = createHash("sha256").update(bytes).digest("hex");
    const given = normalizeSha256(doc.sha256);
    if (given && given !== sha) {
      f.shaMismatch++;
      log(`warning: _storage ${doc._id}: sha256 in the snapshot (${given}) differs from its bytes (${sha}); the bytes win`);
    }
    for (const shard of targets) {
      const q = new URLSearchParams({ shard, sha256: sha, ...(typeof doc.contentType === "string" ? { contentType: doc.contentType } : {}) });
      try {
        await admin.call("PUT", `/api/_ember/import/blob?${q}`, new Uint8Array(bytes), { "content-length": String(bytes.length) });
      } catch (e) {
        if ((e as { code?: string }).code === "files_unavailable") {
          bucketless = true;
          report.warnings.push("this deployment has no files bucket (resources.files in ember.json): _storage was not imported");
          log("warning: no files bucket: _storage is not imported");
          break;
        }
        throw e;
      }
      f.uploads++;
      let list = rows.get(shard);
      if (!list) rows.set(shard, (list = []));
      list.push({ id: doc._id, sha256: sha, size: bytes.length, contentType: typeof doc.contentType === "string" ? doc.contentType : null, createdAt: doc._creationTime });
      if (list.length >= 200) await flush(shard);
    }
    if (!bucketless) f.imported++;
    if (state && line % 200 === 0) {
      for (const s of [...rows.keys()]) await flush(s);
      // (Never back: what is sent again is sent to some shards only.)
      state.files.line = Math.max(state.files.line, line);
      state.files.imported = Math.max(state.files.imported, f.imported);
      save();
    }
  }
  for (const s of [...rows.keys()]) await flush(s);
  if (state && !bucketless) {
    state.files = { line, done: true, imported: f.imported };
    save();
  }
  log(`_storage: ${f.entries} entries, ${f.imported} imported, ${f.skipped} not referenced (skipped), ${f.missingBytes} without bytes`);
  if (f.skipped) {
    const text = `${f.skipped} file(s) of the snapshot were not imported: no v.file() field names them, and \`route("_storage", doc)\` of import.config gives no shard. Where the app has their ids in a string, or outside of the database, return their shard there`;
    report.warnings.push(text);
    log(`warning: ${text}`);
  }
}

// ------------------------------------------------------------------------------------------------ verify

export type VerifyMismatch = { table: string; shard: string; expected: { count: number; sum: string }; actual: { count: number; sum: string } };

export interface VerifyReport {
  ok: boolean;
  compared: number;
  mismatches: VerifyMismatch[];
  /** Snapshot notes (e.g. a storage entry whose declared sha256 is not its bytes': the import stored the bytes'). */
  warnings: string[];
}

/** Recomputes what the import sends and compares, per table and shard, counts and the order-independent hash. */
export async function verifyConvex(o: { project: Project; zip: string; target: ImportTarget; only?: string[]; log?: (l: string) => void }): Promise<VerifyReport> {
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
        h.add(doc);
      }
    }
    const warnings: string[] = [];
    const withStorage = !!snap.storage && snap.blobs.size > 0 && (!only || only.has("_storage"));
    if (withStorage) {
      for await (const text of snap.zip.lines(snap.storage!)) {
        const doc = JSON.parse(text) as ImportDoc & { sha256?: unknown; contentType?: unknown };
        const blob = snap.blobs.get(doc._id);
        if (!blob) continue;
        const targets = storageTargets(config, refs, doc);
        if (!targets.length) continue;
        // As the import: the bytes' hash and length, not what the snapshot declares (a difference is only reported).
        const { sha256: sha, size } = await snap.zip.digest(blob);
        const given = normalizeSha256(doc.sha256);
        if (given && given !== sha) {
          warnings.push(`_storage ${doc._id}: sha256 in the snapshot (${given}) differs from its bytes (${sha}); the import stored the bytes' hash`);
          log(`warning: ${warnings[warnings.length - 1]}`);
        }
        for (const s of targets) {
          shards.add(s);
          let h = expected.get(key("_storage", s));
          if (!h) expected.set(key("_storage", s), (h = new DocSetHash()));
          h.add(storageDigestDoc({ id: doc._id, sha256: sha, size, contentType: typeof doc.contentType === "string" ? doc.contentType : null }));
        }
      }
    }
    const admin = new AdminClient(o.target);
    const tables = [...p.tables.filter((t) => !only || only.has(t)), ...(withStorage ? ["_storage"] : [])];
    const mismatches: VerifyMismatch[] = [];
    let compared = 0;
    for (const shard of [...shards].sort()) {
      for (const table of tables) {
        // Not a copy: the import writes none, and its rows follow the source's in their own time.
        if (isCopy(manifest, table, shard)) continue;
        const got = new DocSetHash();
        let after = 0;
        for (;;) {
          const page = await admin.call<{ count: number; sum: string; next: number | null }>("GET", `/api/_ember/import/hash?${new URLSearchParams({ shard, table, after: String(after), limit: "2000" })}`);
          got.merge(page);
          if (page.next === null) break;
          after = page.next;
        }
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
