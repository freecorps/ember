// The bodies of `v.blob()` fields after their write (docs/design/blob-fields.md §3, §5): which of them wait for their copy to R2,
// which may go, where one is read, and the URL it is served at. Statements only: the runtime's `blobs.ts` moves the bytes, and
// `emberTest` reads them. The writes are in blobs.ts.

import type { BlobRef } from "@freecorps/ember-values";
import { BLOB_GRACE_MS, BLOB_KEEP_BYTES, BLOBS_KEPT, BLOBS_NEW, deletedUpTo, setDeletedUpTo, TEXT_TYPE, type BlobBacklog, BLOB_BACKLOG_BYTES, TABLE_COLUMN } from "./blobs.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError } from "./errors.ts";
import { contentDisposition, FILES_TABLE, IS_BLOB, parseBlobKey, signedCacheControl, signedRead, signedWindow, type FileStoreOptions, type GetUrlOptions, type SignedRead } from "./files.ts";
import { openImport } from "./import-window.ts";
import { hex, hmacSha256 } from "./sigv4.ts";
import { OLD_BODY } from "./storage-ids.ts";

/** `ctx.blobs` of queries and mutations. */
export interface BlobReader {
  /**
   * A URL that serves the body to whoever has it, until it expires; `null` when it is gone. It takes the reference of any body of
   * this shard and does not know who may read it: read the document, decide, and give the reference that it holds.
   */
  url(ref: BlobRef, opts?: GetUrlOptions): string | null;
}
/** @internal `ctx.blobs` of mutations: also how many documents refer to a body now, for the e2ee migrations (which old bodies others still hold), and how much waits for its copy to R2. */
export interface MutationBlobs extends BlobReader {
  references(ref: BlobRef): number;
  backlog(): { bytes: number; limit: number };
}
/** `ctx.blobs` of actions. */
export interface ActionBlobs {
  /** The content as it was written, a string or bytes; `null` when it is gone. As for `url`, the caller decides who may read it. */
  get(ref: BlobRef): Promise<string | Uint8Array | null>;
  url(ref: BlobRef, opts?: GetUrlOptions): Promise<string | null>;
}

/** The id in what an app gave as a reference. */
export function blobIdOf(ref: unknown, what: string): string {
  const id = typeof ref === "object" && ref !== null ? (ref as { id?: unknown }).id : undefined;
  if (typeof id !== "string") throw new EmberError("ValidationError", `${what}: expected the reference that a document's v.blob() field holds`);
  return id;
}

// ------------------------------------------------------------------------------------------------ URLs

/** What a blob's URL says, all of it signed. */
export type BlobTicket = {
  key: string;
  /** Seconds. */
  exp: number;
  /** Written as a string (else as bytes): the type it is served with. */
  text: boolean;
  /** Up to `BLOB_KEEP_BYTES`: the shard is asked first, else R2. Where the body is now is not said, or the URL would change with the copy. */
  small: boolean;
  /** The file name to save it under. */
  name: string;
};
const signature = (secret: string, t: BlobTicket): string => hex(hmacSha256(secret, `ember-blob\n${t.key}\n${t.exp}\n${t.text ? "t" : "b"}${t.small ? "s" : "l"}\n${t.name}`));

/** Signs the URLs of `/api/storage/blob`, which the Worker serves whether or not files have presigned ones. */
export type BlobUrls = (t: BlobTicket) => string;
export const blobUrls = (o: { secret: string; base: string }): BlobUrls => (t) => {
  const qs = new URLSearchParams({ k: t.key, exp: String(t.exp), c: `${t.text ? "t" : "b"}${t.small ? "s" : "l"}` });
  if (t.name) qs.set("dl", t.name);
  qs.set("sig", signature(o.secret, t));
  return `${o.base}/blob?${qs}`;
};

/** What the query of a blob's URL says, when one of `secrets` signed it. Not yet whether it has expired. */
export function readBlobTicket(query: URLSearchParams, secrets: readonly string[], equal: (a: string, b: string) => boolean): (BlobTicket & { shard: string; id: string }) | null {
  const key = query.get("k") ?? "";
  const exp = Number(query.get("exp"));
  const kind = query.get("c") ?? "";
  if (!/^[tb][sl]$/.test(kind) || !Number.isSafeInteger(exp)) return null;
  const t: BlobTicket = { key, exp, text: kind[0] === "t", small: kind[1] === "s", name: query.get("dl") ?? "" };
  const sig = query.get("sig") ?? "";
  if (!secrets.some((s) => equal(sig, signature(s, t)))) return null;
  const at = parseBlobKey(key);
  return at && { ...t, ...at };
}

/** The headers of a body, the same from R2 and from the shard. Its content is never a page of the server's origin. */
export function blobHeaders(t: Pick<BlobTicket, "text" | "name"> & { id: string }): Record<string, string> {
  return {
    "content-type": t.text ? TEXT_TYPE : "application/octet-stream",
    "content-disposition": t.name ? contentDisposition(t.name) : "attachment",
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; sandbox",
    etag: `"${t.id}"`,
    "cache-control": "private, max-age=3600, immutable",
  };
}

/** `If-None-Match` (RFC 9110 §13.1.2: a list, compared weakly) names `etag`. */
const matchesEtag = (header: string | null, etag: string): boolean => header !== null && header.split(",").some((x) => x.trim() === "*" || x.trim().replace(/^W\//, "") === etag);

/** The answer to a blob's URL, or why there is none (status, code, message). `Range` is ignored: a body has at most 2 MiB. */
export async function serveBlob(
  request: Request,
  query: URLSearchParams,
  o: { secrets: readonly string[]; equal: (a: string, b: string) => boolean; now: number; read: (t: BlobTicket & { shard: string; id: string }) => Promise<Uint8Array | null> },
): Promise<Response | [status: number, code: string, message: string]> {
  if (request.method !== "GET" && request.method !== "HEAD") return [405, "method_not_allowed", "use GET"];
  const t = readBlobTicket(query, o.secrets, o.equal);
  if (!t) return [403, "bad_signature", "invalid signature"];
  if (t.exp * 1000 < o.now) return [403, "expired", "the URL has expired"];
  const headers = new Headers({ ...blobHeaders(t), "cache-control": signedCacheControl(t.exp, o.now) });
  const bytes = await o.read(t);
  if (!bytes) return [404, "not_found", "no such body"];
  // The content of an id never changes.
  if (matchesEtag(request.headers.get("if-none-match"), `"${t.id}"`)) return new Response(null, { status: 304, headers });
  headers.set("content-length", String(bytes.byteLength));
  return new Response(request.method === "HEAD" ? null : (bytes as Uint8Array<ArrayBuffer>), { headers });
}

/** A body as the app wrote it. */
export const blobContent = (text: boolean, bytes: Uint8Array): string | Uint8Array =>
  // (`ignoreBOM`: a string that began with one keeps it.)
  text ? new TextDecoder("utf-8", { fatal: false, ignoreBOM: true }).decode(bytes) : bytes;

// ------------------------------------------------------------------------------------------------ the shard's rows

/** A body to copy. */
export type WaitingBody = { id: string; key: string; type: string; bytes: Uint8Array };
/** A body that no document has held for the whole grace. */
export type DueBody = { id: string; key: string; zeroSince: number; /** Its object is in R2, or may be: a copy that was not recorded. */ object: boolean };
/** A body as it is kept: with its bytes when this shard has them, else R2 does. */
export type StoredBody = { key: string; text: boolean; size: number; bytes: Uint8Array | null };

/** The bodies of one table's `v.blob()` fields. */
export type BlobTableUsage = {
  table: string;
  bodies: number;
  bytes: number;
  /** Of these, the ones whose bytes are in the shard: up to `BLOB_KEEP_BYTES`, or not copied yet. */
  hereBodies: number;
  hereBytes: number;
  /** Deleted or replaced: they stay for the grace, and are in none of the numbers above. */
  goneBodies: number;
  goneBytes: number;
  /** When the last of them lost its last document; null: there is none. */
  goneAt: number | null;
  /** One of them is small enough to stay in the database until it is deleted, so a point-in-time restore has it for longer. */
  goneHere: boolean;
};
export type BlobUsage = { tables: BlobTableUsage[]; /** Not every row was read: there is at least this much. */ atLeast: boolean };
/** And what says when the deleted ones go: the grace, and this shard's last restore (nothing is deleted before the grace has passed since it). */
export type BlobUsageDates = BlobUsage & { graceMs: number; restoredAt: number | null };
/** What waits for its copy to R2. */
export type BlobWaiting = { bodies: number; bytes: number; /** When the oldest was written. */ oldestAt: number | null; /** Past this many bytes, writes are refused (`BlobBacklogFull`). */ limit: number };

/** Rows of `_files` that `usage` reads: it has no index to go by, and each row read is billed. */
export const BLOB_USAGE_ROWS = 100_000;
/** A statement takes 100 values at most. */
const KEYS_PER_READ = 90;

const asBytes = (x: unknown): Uint8Array => (x instanceof Uint8Array ? x : new Uint8Array(x as ArrayBuffer));

/** The bodies of a shard. Each of `copied` and `collected` belongs in one transaction, the caller's. */
export class BlobBodies {
  constructor(
    private readonly exec: (sql: string, ...params: SqlValue[]) => SqlRow[],
    private readonly options: Pick<FileStoreOptions, "blobBacklogBytes" | "blobGraceMs" | "blobUrls" | "urlTtlSeconds">,
    private readonly backlog: BlobBacklog = { bytes: undefined },
  ) {}

  static ofDriver(driver: SqlDriver, options: FileStoreOptions): BlobBodies {
    return new BlobBodies((sql, ...p) => driver.exec(sql, ...p).rows, options, options.blobBacklog);
  }

  /** `exec`, or nothing in a shard that never had a body: it has not the tables. */
  private rows(sql: string, ...params: SqlValue[]): SqlRow[] {
    try {
      return this.exec(sql, ...params);
    } catch (e) {
      if (/no such table/i.test(String((e as Error | null)?.message ?? e))) return [];
      throw e;
    }
  }

  /** Whether a body waits for its copy, other than `except`; null in a shard that never had a body. */
  isWaiting(except: readonly string[] = []): boolean | null {
    const r = this.rows(`SELECT EXISTS (SELECT 1 FROM ${WAITING}) AS x`, JSON.stringify(except))[0];
    return r ? Boolean(r.x) : null;
  }

  /** What waits; null in a shard that never had a body. It reads each of them, not its bytes: up to some 65,000 rows. */
  backlogNow(): BlobWaiting | null {
    const [r] = this.rows(`SELECT count(*) AS n, coalesce(sum(length("bytes")), 0) AS bytes FROM ${q(BLOBS_NEW)}`);
    if (!r) return null;
    // Ids are in the order of their writes.
    const [first] = Number(r.n) ? this.rows(`SELECT f."created_at" AS at FROM ${WAITING} ORDER BY n."id" LIMIT 1`, "[]") : [];
    return { bodies: Number(r.n), bytes: Number(r.bytes), oldestAt: first ? Number(first.at) : null, limit: this.options.blobBacklogBytes ?? BLOB_BACKLOG_BYTES };
  }

  /** The bytes that wait, as the writes of bodies count them (`BlobBacklogFull` past `limit`): read from the table once, then kept. */
  backlogSize(): { bytes: number; limit: number } {
    return { bytes: (this.backlog.bytes ??= this.backlogNow()?.bytes ?? 0), limit: this.options.blobBacklogBytes ?? BLOB_BACKLOG_BYTES };
  }

  /** The bodies of each table, from the first `rows` rows of `_files`. */
  usage(rows = BLOB_USAGE_ROWS): BlobUsage {
    // (The column comes with the first body.)
    if (this.isWaiting() === null) return { tables: [], atLeast: false };
    const groups = this.exec(
      `SELECT ${IS_BLOB} AS blob, ${q(TABLE_COLUMN)} AS name, "refcount" > 0 AS held, "state" = 'local' AS here, count(*) AS n, coalesce(sum("size"), 0) AS bytes, max("zero_since") AS gone, min("size") AS least ` +
        `FROM (SELECT "state", ${q(TABLE_COLUMN)}, "refcount", "size", "zero_since" FROM ${q(FILES_TABLE)} LIMIT ?) GROUP BY 1, 2, 3, 4`,
      rows,
    );
    const tables = new Map<string, BlobTableUsage>();
    let read = 0;
    for (const g of groups) {
      const [n, bytes] = [Number(g.n), Number(g.bytes)];
      read += n;
      if (!g.blob) continue;
      const table = String(g.name ?? "");
      let t = tables.get(table);
      if (!t) tables.set(table, (t = { table, bodies: 0, bytes: 0, hereBodies: 0, hereBytes: 0, goneBodies: 0, goneBytes: 0, goneAt: null, goneHere: false }));
      if (!g.held) {
        t.goneBodies += n;
        t.goneBytes += bytes;
        t.goneAt = Math.max(t.goneAt ?? 0, Number(g.gone ?? 0));
        t.goneHere ||= Number(g.least) <= BLOB_KEEP_BYTES;
        continue;
      }
      t.bodies += n;
      t.bytes += bytes;
      if (!g.here) continue;
      t.hereBodies += n;
      t.hereBytes += bytes;
    }
    return { tables: [...tables.values()].sort((a, b) => (a.table < b.table ? -1 : 1)), atLeast: read >= rows };
  }

  /** The next bodies to copy, in the order of their ids. */
  waiting(limit: number, except: readonly string[] = []): WaitingBody[] {
    return this.rows(`SELECT n."id" AS id, n."bytes" AS bytes, f."key" AS key, f."content_type" AS type FROM ${WAITING} ORDER BY n."id" LIMIT ?`, JSON.stringify(except), limit).map((r) => ({
      id: String(r.id),
      key: String(r.key),
      type: String(r.type),
      bytes: asBytes(r.bytes),
    }));
  }

  /** R2 has these under these keys: the shard's own bytes go. How many did. */
  copied(bodies: ReadonlyArray<Pick<WaitingBody, "id" | "key">>, now: number): number {
    let n = 0;
    for (const { id, key } of bodies) {
      // Only with the row that says where the body is now: bytes without one, or with another key by now, are the last there are.
      const r = this.exec(`UPDATE ${q(FILES_TABLE)} SET "state" = 'stored', "updated_at" = ? WHERE "id" = ? AND "key" = ? AND "state" = 'local' RETURNING "size"`, now, id, key)[0];
      if (!r) continue;
      this.exec(`DELETE FROM ${q(BLOBS_NEW)} WHERE "id" = ?`, id);
      this.freed(Number(r.size));
      n++;
    }
    return n;
  }

  private freed(bytes: number): void {
    if (this.backlog.bytes !== undefined) this.backlog.bytes = Math.max(0, this.backlog.bytes - bytes);
  }

  get graceMs(): number {
    return this.options.blobGraceMs ?? BLOB_GRACE_MS;
  }

  /** When the first body without a document may go; null: there is none, or none may (`held`; the count that ends that asks again). */
  nextDueAt(held = () => this.held()): number | null {
    // A seek for each state (`_files_gc_due`), and none for the files': their grace is another one.
    const [r] = this.exec(`SELECT ${STATES.map((s, i) => `(SELECT "zero_since" FROM ${UNREFERENCED(s)} ORDER BY "zero_since" LIMIT 1) AS z${i}`).join(", ")}`);
    const at = STATES.map((_, i) => r?.[`z${i}`]).filter((x) => x !== null && x !== undefined).map(Number);
    if (!at.length) return null;
    const first = Math.min(...at);
    if (first <= deletedUpTo(this.exec)) return first;
    return held() ? null : first + this.graceMs;
  }

  /**
   * Whether no more bodies may go for now: an older runtime counted the documents and does not know bodies (import-window.ts), so it said of
   * each that nobody names it. An import of this one needs no such stop: a batch that names a body takes its time back (`Importer.keepBodies`),
   * and one that is let go of meanwhile has none yet (`BlobStore.count`).
   */
  private held(): boolean {
    return openImport(this.exec)?.older === true;
  }

  /** Up to `limit` bodies that no document has held for the grace, or that no document can hold again after a longer one was configured. */
  due(now: number, limit: number): DueBody[] {
    const out: DueBody[] = [];
    const upTo = this.held() ? deletedUpTo(this.exec) : Math.max(now - this.graceMs, deletedUpTo(this.exec));
    for (const s of STATES) {
      if (out.length >= limit) break;
      const rows = this.exec(`SELECT "id", "key", "size", "zero_since" FROM ${UNREFERENCED(s)} AND "zero_since" <= ? ORDER BY "zero_since" LIMIT ?`, upTo, limit - out.length);
      for (const r of rows) out.push({ id: String(r.id), key: String(r.key), zeroSince: Number(r.zero_since), object: s === "stored" || Number(r.size) > BLOB_KEEP_BYTES });
    }
    return out;
  }

  /** The objects of these are about to be deleted. In a transaction of its own, before R2 is asked: from now on nothing refers to them again. */
  deleting(bodies: readonly DueBody[]): void {
    const at = Math.max(...bodies.map((b) => b.zeroSince));
    if (at > deletedUpTo(this.exec)) setDeletedUpTo(this.exec, at);
  }

  /** The objects of these are gone: so go their rows, and the bytes this shard has, unless one has changed since `due`. How many did. */
  collected(bodies: readonly DueBody[]): number {
    let n = 0;
    for (const b of bodies) {
      const r = this.exec(`DELETE FROM ${q(FILES_TABLE)} WHERE "id" = ? AND ${IS_BLOB} AND "refcount" = 0 AND "zero_since" = ? RETURNING "size"`, b.id, b.zeroSince)[0];
      if (!r) continue;
      n++;
      // From both tables, whatever the state says: half-saved data that an operator accepted may have a `stored` body with its bytes still here.
      this.rows(`DELETE FROM ${q(BLOBS_KEPT)} WHERE "id" = ?`, b.id);
      if (this.rows(`DELETE FROM ${q(BLOBS_NEW)} WHERE "id" = ? RETURNING 1 AS x`, b.id).length) this.freed(Number(r.size));
    }
    return n;
  }

  /**
   * Which of these objects no row names, whatever its state (the sweep). No row gets such a key later: a body has a new one,
   * and only the collector takes away a row that had one (docs/design/blob-fields.md §7).
   */
  withoutRow(keys: readonly string[]): string[] {
    const out: string[] = [];
    for (let i = 0; i < keys.length; i += KEYS_PER_READ) {
      const some = keys.slice(i, i + KEYS_PER_READ);
      const has = new Set(this.rows(`SELECT "key" FROM ${q(FILES_TABLE)} WHERE "key" IN (${some.map(() => "?").join(", ")})`, ...some).map((r) => r.key));
      out.push(...some.filter((k) => !has.has(k)));
    }
    return out;
  }

  /** The body `id`; null for one that is not here any more, for a file's id, and for the row of an old key (`Importer.bodies`). */
  read(id: string): StoredBody | null {
    if (id.startsWith(OLD_BODY)) return null;
    const r = this.exec(`SELECT "key", "size", "content_type", "state" FROM ${q(FILES_TABLE)} WHERE "id" = ? AND ${IS_BLOB}`, id)[0];
    if (!r) return null;
    // One table after the other: the same data may have only one of them.
    const at = (table: string) => this.rows(`SELECT "bytes" FROM ${q(table)} WHERE "id" = ?`, id)[0]?.bytes;
    const bytes = r.state === "local" ? (at(BLOBS_KEPT) ?? at(BLOBS_NEW)) : undefined;
    return { key: String(r.key), text: r.content_type === TEXT_TYPE, size: Number(r.size), bytes: bytes === undefined ? null : asBytes(bytes) };
  }

  /** How often documents refer to a body, after this transaction's writes so far; 0 for one that is not here. */
  references(ref: unknown): number {
    return Number(this.exec(`SELECT "refcount" FROM ${q(FILES_TABLE)} WHERE "id" = ? AND ${IS_BLOB}`, blobIdOf(ref, "ctx.blobs.references"))[0]?.refcount ?? 0);
  }

  /** What a read set says of the URL that `url` gives for the same arguments. */
  signedRead(opts: GetUrlOptions = {}, now: number): SignedRead {
    return signedRead(now, opts.expiresIn ?? this.options.urlTtlSeconds);
  }

  url(ref: unknown, opts: GetUrlOptions = {}, now: number): string | null {
    const id = blobIdOf(ref, "ctx.blobs.url");
    if (id.startsWith(OLD_BODY)) return null;
    const r = this.exec(`SELECT "key", "size", "content_type" FROM ${q(FILES_TABLE)} WHERE "id" = ? AND ${IS_BLOB}`, id)[0];
    if (!r) return null;
    if (!this.options.blobUrls) throw new EmberError("StorageError", "storage is not configured (no EMBER_FILES bucket binding)");
    const { from, seconds } = signedWindow(now, opts.expiresIn ?? this.options.urlTtlSeconds);
    return this.options.blobUrls({ key: String(r.key), exp: Math.floor(from / 1000) + seconds, text: r.content_type === TEXT_TYPE, small: Number(r.size) <= BLOB_KEEP_BYTES, name: opts.download ?? "" });
  }
}

const STATES = ["local", "stored"] as const;
/** The bodies to copy: those whose row says that the bytes are still here. */
/** (`CROSS JOIN`: from the few that wait to their rows. Left to choose, SQLite reads all of `_files`, once for each start of the shard.) */
const WAITING = `${q(BLOBS_NEW)} n CROSS JOIN ${q(FILES_TABLE)} f ON f."id" = n."id" AND f."state" = 'local' WHERE n."id" NOT IN (SELECT "value" FROM json_each(?))`;
const UNREFERENCED = (state: string) => `${q(FILES_TABLE)} WHERE "refcount" = 0 AND "zero_since" IS NOT NULL AND "state" = '${state}'`;
