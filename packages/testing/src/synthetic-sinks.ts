// Thin sinks over `SyntheticData.rows()` (`@freecorps/ember-testing/synthetic`): batches for a loader mutation, and
// the `ember export` ZIP that `ember import ember` reads (contracts.md "Importing from Convex"). Pure JS.

import { bytesToBase64, encodeJson } from "@freecorps/ember-values";
import type { SyntheticDoc, SyntheticRow } from "./synthetic.ts";
import { ZipStream } from "./synthetic-zip.ts";

/** One loader mutation call: documents of one table for one shard, each carrying its `_id` (no `_creationTime`). */
export interface SyntheticBatch {
  shard: string;
  table: string;
  docs: Array<{ _id: string } & Record<string, unknown>>;
}

/** What a sink's `check` takes: the `SyntheticData` the rows come from (its `checkRow`). */
export interface RowChecker {
  checkRow(row: { table: string; tenant: number; row: number; doc: SyntheticDoc }): void;
}

export interface LoaderBatchOptions {
  /** Documents per batch (default 500). Mind the engine's 8k rows written per transaction: index entries count. */
  maxDocs?: number;
  /** Tagged-JSON bytes per batch (default 512 KiB; a mutation's arguments go over the wire as JSON). */
  maxBytes?: number;
  /**
   * Check every document (overrides included) against its table's validator before batching it: pass the
   * `SyntheticData` the rows come from (`loaderBatches(data.rows(), { check: data })`). A refused one throws.
   */
  check?: RowChecker;
}

/**
 * Groups rows into loader batches: consecutive rows of the same (shard, table), up to `maxDocs` / `maxBytes`. The
 * app's loader mutation inserts each with its id (the creation time is the id's), e.g.:
 *
 *   for (const { _id, ...fields } of docs) ctx.db.insert(table, fields, { id: _id });
 */
export function* loaderBatches(rows: Iterable<SyntheticRow>, o: LoaderBatchOptions = {}): Generator<SyntheticBatch> {
  const maxDocs = o.maxDocs ?? 500;
  const maxBytes = o.maxBytes ?? 512 * 1024;
  if (!(Number.isSafeInteger(maxDocs) && maxDocs > 0)) throw new RangeError("loaderBatches: maxDocs must be a positive integer");
  if (!(Number.isSafeInteger(maxBytes) && maxBytes > 0)) throw new RangeError("loaderBatches: maxBytes must be a positive integer");
  const check = checkerOf(o.check, "loaderBatches");
  let cur: SyntheticBatch | undefined;
  let bytes = 0;
  for (const r of rows) {
    check?.checkRow(r);
    const { _creationTime: _, ...doc } = r.doc;
    const size = encodeJson(doc).length + 1;
    if (cur && (cur.shard !== r.shard || cur.table !== r.table || cur.docs.length >= maxDocs || bytes + size > maxBytes)) {
      yield cur;
      cur = undefined;
    }
    if (!cur) {
      cur = { shard: r.shard, table: r.table, docs: [] };
      bytes = 0;
    }
    cur.docs.push(doc as SyntheticBatch["docs"][number]);
    bytes += size;
  }
  if (cur) yield cur;
}

export interface EmberExportZipOptions {
  /** `project` in `ember-export.json` (informational). Default `"synthetic"`. */
  project?: string;
  /** `createdAt` in `ember-export.json` (ms). Default 0, so the same rows give the same bytes. */
  createdAt?: number;
  /** Bytes buffered before a chunk is emitted. Default 256 KiB. */
  chunkBytes?: number;
  /** As `loaderBatches`'s `check`: the `SyntheticData` the rows come from, to check every document. */
  check?: RowChecker;
}

function checkerOf(c: RowChecker | undefined, sink: string): RowChecker | undefined {
  if (c !== undefined && typeof (c as Partial<RowChecker>)?.checkRow !== "function") throw new TypeError(`${sink}: check must be the SyntheticData the rows come from`);
  return c;
}

const b64url = (s: string): string => bytesToBase64(new TextEncoder().encode(s), true);

/**
 * The rows as an `ember export` ZIP, in chunks to write as they come (a file, an R2 multipart upload):
 * `shards/<base64url(shard)>/<table>/documents.jsonl` (tagged JSON with `_id` and `_creationTime`, one per line) and
 * `ember-export.json` last. `ember import ember <zip>` loads it as is. Each (shard, table) must be contiguous in
 * `rows`, as `SyntheticData.rows()` yields them. A raw import makes tables for imported
 * documents (docs/design/compact-import.md): load through mutations (`loaderBatches`) for those that a running app has.
 */
export function* emberExportZip(rows: Iterable<SyntheticRow>, o: EmberExportZipOptions = {}): Generator<Uint8Array> {
  const chunkBytes = o.chunkBytes ?? 256 * 1024;
  if (!(Number.isSafeInteger(chunkBytes) && chunkBytes > 0)) throw new RangeError("emberExportZip: chunkBytes must be a positive integer");
  if (o.createdAt !== undefined && !(Number.isSafeInteger(o.createdAt) && o.createdAt >= 0)) throw new RangeError("emberExportZip: createdAt must be a timestamp in ms");
  if (o.project !== undefined && typeof o.project !== "string") throw new TypeError("emberExportZip: project must be a string");
  const check = checkerOf(o.check, "emberExportZip");
  const zip = new ZipStream();
  const enc = new TextEncoder();
  const shards = new Map<string, Record<string, number>>();
  const done = new Set<string>();
  let open: string | undefined;
  let buf: string[] = [];
  let bufLen = 0;
  const flush = (): Uint8Array | undefined => {
    if (!buf.length) return undefined;
    const bytes = enc.encode(buf.join(""));
    buf = [];
    bufLen = 0;
    return zip.write(bytes);
  };
  for (const r of rows) {
    check?.checkRow(r);
    const key = `${r.shard}\u0000${r.table}`;
    if (key !== open) {
      if (open !== undefined) {
        const c = flush();
        if (c) yield c;
        yield zip.end();
      }
      if (done.has(key)) throw new Error(`emberExportZip: rows of ${r.table} in ${r.shard} are not contiguous`);
      done.add(key);
      open = key;
      yield zip.begin(`shards/${b64url(r.shard)}/${r.table}/documents.jsonl`);
    }
    let tables = shards.get(r.shard);
    if (!tables) shards.set(r.shard, (tables = {}));
    tables[r.table] = (tables[r.table] ?? 0) + 1;
    const line = `${encodeJson(r.doc)}\n`;
    buf.push(line);
    bufLen += line.length;
    if (bufLen >= chunkBytes) yield flush()!;
  }
  if (open !== undefined) {
    const c = flush();
    if (c) yield c;
    yield zip.end();
  }
  const manifest = {
    format: "ember-export",
    version: 1,
    project: o.project ?? "synthetic",
    createdAt: o.createdAt ?? 0,
    shards: [...shards].map(([name, tables]) => ({ name, foreignIds: null, classicTables: [], tables, files: 0 })),
  };
  yield zip.begin("ember-export.json");
  yield zip.write(enc.encode(JSON.stringify(manifest, null, 2)));
  yield zip.end();
  yield zip.finish();
}
