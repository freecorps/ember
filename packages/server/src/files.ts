// Files (PLAN §7, D9): metadata in the shard's `_files` table, bytes in R2. Pure TS and synchronous — what the
// engine needs inside queries and mutations (`ctx.storage`) and what the runtime's Shard DO uses for its RPCs
// (upload checks, confirmation, GC). The R2 I/O itself lives in @freecorps/ember-runtime.
//
// Object keys (decided in docs/design/contracts.md "Files"):
//   f/<b64url(shard)>/<sha256>          content-addressed object, owned by that shard
//   t/<b64url(shard)>/<storageId>       upload whose sha256 was not known up front (or multipart); finalized by
//                                       hashing + copying to the f/ key, then deleted (R2 lifecycle expires t/)
// Content is deduplicated per shard, not across shards: each shard owns its prefix, so the per-shard refcount is
// the whole truth and GC needs no cross-shard coordination.

import type { Shape } from "@freecorps/ember-values";
import type { BlobUrls } from "./blob-bodies.ts";
import type { BlobBacklog } from "./blobs.ts";
import { q, type SqlDriver, type SqlRow, type SqlValue } from "./driver.ts";
import { EmberError, type EmberErrorCode } from "./errors.ts";
import { ulid } from "./ids.ts";
import { openImport, settlesAt, type OpenImport } from "./import-window.ts";
import { base64, encodeKeyPath, hexToBytes, hmacSha256, hex, presignUrl, type SigV4Credentials } from "./sigv4.ts";
import { isStorageId, STORAGE_ID_RE } from "./storage-ids.ts";

export const FILES_TABLE = "_files";
/**
 * The states of a blob's row (a body of a `v.blob()` field, blobs.ts): its bytes are in the shard, or in R2. Never a `FileState`, so
 * what works on files by naming their states leaves blobs alone.
 */
const BLOB_STATES: readonly string[] = ["local", "stored"];
/** @internal */
export const IS_BLOB = `"state" IN (${BLOB_STATES.map((s) => `'${s}'`).join(", ")})`;
export const STORAGE_ID_PREFIX = "_storage";
export const DEFAULT_GC_GRACE_MS = 24 * 3_600_000;
/** Below this a single presigned PUT is used; S3 caps a single PUT at ~5 GiB. */
export const MAX_SINGLE_PUT = 5 * 1024 ** 3 - 5 * 1024 ** 2;
export const MIN_PART_SIZE = 5 * 1024 ** 2;
export const DEFAULT_PART_SIZE = 10 * 1024 ** 2;
export const MAX_PARTS = 10_000;
export const DEFAULT_URL_TTL_S = 3600;
/** `getUrl` signs with time rounded down to a window, so a query's value is stable while it re-runs. This is the shortest (`signedWindow`). */
export const URL_TIME_WINDOW_MS = 5 * 60_000;
/** The longest a presigned R2 URL may be good for. */
const S3_MAX_TTL_S = 604_800;
/** @internal The message of the refusal while the object of the same content is being deleted: over within moments, as a rule. */
export const OBJECT_BUSY = "the object is being garbage collected; retry shortly";
/** A GC turn whose object deletes failed is retried after this. */
export const GC_RETRY_MS = 60_000;
/**
 * How long an orphan sweep's claim (its tombstone, `FileStore.orphans`) is the sweep's alone: no GC turn takes a
 * tombstone over sooner than this after the claim (it is due GC_RETRY_MS later). Far longer than the sweep takes between
 * claiming and deleting, and the sweep does not delete when its claim came back after half of it (`deleteOrphans`).
 * Known limit: a delete already sent that stayed in flight past the claim and was applied afterwards could still
 * remove an object stored again meanwhile (the R2 binding has no conditional delete to rule that out).
 */
export const ORPHAN_CLAIM_MS = 5 * 60_000;

/** Deleted, and not gone yet (`_files_gone`). A failed upload is no deleted file: it never had bytes. */
const GONE = `("state" = 'deleting' OR ("state" != 'failed' AND "zero_since" = 0))`;

export const FILES_DDL = [
  `CREATE TABLE IF NOT EXISTS "_files" ("id" TEXT PRIMARY KEY, "sha256" TEXT, "size" INTEGER, "content_type" TEXT, ` +
    `"refcount" INTEGER NOT NULL DEFAULT 0, "state" TEXT NOT NULL, "key" TEXT NOT NULL, "etag" TEXT, "token" TEXT NOT NULL, ` +
    `"multipart" INTEGER NOT NULL DEFAULT 0, "created_at" INTEGER NOT NULL, "updated_at" INTEGER NOT NULL, "zero_since" INTEGER) STRICT`,
  `CREATE INDEX IF NOT EXISTS "_files_sha" ON "_files" ("sha256")`,
  `CREATE INDEX IF NOT EXISTS "_files_key" ON "_files" ("key")`,
  // Unreferenced rows by state, oldest first: `nextGcAt` takes one seek per state and `gcBegin` a `zero_since` range per
  // state. It replaces `_files_gc` ("zero_since") WHERE "refcount" = 0, in which finding the oldest row of one state
  // walked past every unreferenced row of the others (all of them when that state had none).
  `CREATE INDEX IF NOT EXISTS "_files_gc_due" ON "_files" ("state", "zero_since") WHERE "refcount" = 0 AND "zero_since" IS NOT NULL`,
  `DROP INDEX IF EXISTS "_files_gc"`,
  // The rows a GC turn holds (few): `nextGcAt` and the stale-turn retry find them without a table scan.
  `CREATE INDEX IF NOT EXISTS "_files_deleting" ON "_files" ("updated_at") WHERE "state" = 'deleting'`,
  // The files that were deleted and are not gone (few), by content: `FileStore.stored`.
  `CREATE INDEX IF NOT EXISTS "_files_gone" ON "_files" ("sha256") WHERE "sha256" IS NOT NULL AND ${GONE}`,
  // The files stored with `collect`. A table of its own: a release that does not know it leaves it alone.
  `CREATE TABLE IF NOT EXISTS "_files_collect" ("id" TEXT PRIMARY KEY, "until_named" INTEGER NOT NULL) STRICT, WITHOUT ROWID`,
  // The files deleted with `deleteInUse: "allow"`, for good: the documents that named them still do. A release that does not know it leaves it alone too.
  `CREATE TABLE IF NOT EXISTS "_files_deleted" ("id" TEXT PRIMARY KEY, "at" INTEGER NOT NULL) STRICT, WITHOUT ROWID`,
];

/**
 * Whether there is anything to read of a part that `OpenedFile.read` is asked for; a part that is not inside the file is
 * refused, so that a wrong offset is no shorter answer.
 * @internal
 */
export function checkFilePart(id: string, size: number, offset: number, length: number): boolean {
  const ok = Number.isSafeInteger(offset) && Number.isSafeInteger(length) && offset >= 0 && length >= 0 && offset + length <= size;
  if (!ok) throw err("ValidationError", `ctx.storage.open: read(${offset}, ${length}) is not a part of ${id}, which has ${size} bytes: read(offset, length) takes two whole numbers from 0, up to the end of the file`);
  return length > 0;
}
/** @internal */
export const fileChanged = (id: string) => err("FileChanged", `File ${id} was deleted or replaced after ctx.storage.open: open it again (null: it is gone)`);

/** How many files of one content `FileStore.readyOf` and `stored` look at for one that was not deleted. */
const COPIES_SEEN = 64;
/** `keepDue` waits up to this long (or one more grace period, if that is shorter), for files stored one after the other to be one turn. */
const KEEP_SLACK_MS = 3_600_000;
/** How many files one turn keeps for good at most. */
const KEEP_BATCH = 500;
/** The start of a grace period. (0 says that the file was deleted, and a test's clock may start there.) */
const since = (now: number) => Math.max(1, now);

/** `DELETE … WHERE id IN (…)` in chunks under the 100 bind parameters of DO SQLite. */
const ID_CHUNK = 90;

export type FileState = "pending" | "ready" | "deleting" | "failed";

/** Every state but `deleting` (the ones a GC turn takes rows from): a new FileState fails to compile until listed. */
const GC_STATE_LIST = Object.keys({ pending: 1, ready: 1, failed: 1 } satisfies Record<Exclude<FileState, "deleting">, 1>) as Array<
  Exclude<FileState, "deleting">
>;
/** GC_STATE_LIST as an SQL list. */
const GC_STATES = `(${GC_STATE_LIST.map((x) => `'${x}'`).join(", ")})`;
/** The rows `_files_gc_due` holds (its WHERE): queries repeat it so the planner can use the index. */
const UNREFERENCED = `"refcount" = 0 AND "zero_since" IS NOT NULL`;
/**
 * @internal Whether the file `id` (an SQL expression) was deleted with `deleteInUse: "allow"`, and stayed so: it is in the record, and has
 * no row but one that waits for the collector. Only an import of its bytes brings it back; one by a release that does not know the
 * record leaves the id in it. This is the one definition, for the store, the recount, the export and the import.
 */
export const wasDeleted = (id: string) =>
  `EXISTS (SELECT 1 FROM "_files_deleted" AS d WHERE d."id" = ${id} AND NOT EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS alive WHERE alive."id" = d."id" AND alive."state" != 'deleting' AND NOT (alive."refcount" = 0 AND alive."zero_since" IS 0)))`;
/** Stored with `collect` (see `CollectFile`). */
const MARKED = `EXISTS (SELECT 1 FROM "_files_collect" AS c WHERE c."id" = ${q(FILES_TABLE)}."id")`;
/** The oldest stored files that nobody deleted and whose grace period is over (its end is the parameter): what "keep" looks at in one turn. */
const KEEP_DUE = `"id" IN (SELECT "id" FROM ${q(FILES_TABLE)} WHERE ${UNREFERENCED} AND "state" = 'ready' AND "zero_since" > 0 AND "zero_since" <= ? ORDER BY "zero_since" LIMIT ${KEEP_BATCH})`;

/**
 * `ctx.storage.getMetadata(id)`. The Convex `_storage` document's fields are here too, under the same names (`_id`,
 * `_creationTime`, `sha256`, `size`, `contentType`), so ports of `ctx.db.system.get(id)` keep their field reads. One
 * difference: `sha256` is lowercase hex here (Convex: base64); `size`/`sha256` are null until the upload is verified.
 */
export interface FileMetadata {
  /** = `storageId` (Convex `_storage._id`). */
  _id: string;
  /** = `createdAt` (Convex `_storage._creationTime`). */
  _creationTime: number;
  storageId: string;
  sha256: string | null;
  size: number | null;
  contentType: string | null;
  state: FileState;
  createdAt: number;
}

/**
 * Whether the collector takes one file where the app keeps those that no document names (`storage: { unreferenced: "keep" }`):
 * "unused", whenever no `v.file()` field names it, as with "collect" (what a component stores for itself, and lets go when it
 * deletes its row); "abandoned", only as long as none ever has (a file whose document may never be written: the action died
 * between the two). Under "collect" it changes nothing. With `fileIds: "shared"`, bytes that the app has stored itself
 * stay the app's.
 */
export type CollectFile = "unused" | "abandoned";

export interface DeleteFileOptions {
  /**
   * "abandoned": only a file that was stored with `collect: "abandoned"`, that no document has named, and that nobody else got since (as the
   * same bytes stored again with `fileIds: "shared"`). Any other stays, without an error. For an action that takes back what it stored.
   */
  only?: "abandoned";
  /** "refuse": as in an app without `deleteInUse: "allow"`, for code that must never take a file from a document. */
  inUse?: "refuse";
}

export interface UploadOptions {
  contentType?: string;
  /** See `CollectFile`. */
  collect?: CollectFile;
  /** Bytes. Signed into the PUT (`content-length`) when known: R2 rejects another size. */
  size?: number;
  /** Hex SHA-256 of the content. Known up front: the object goes straight to its content-addressed key. */
  sha256?: string;
  /** Force a multipart upload (the client does this above its threshold). */
  multipart?: boolean;
}

/** What `ctx.storage.generateUploadUrl()` returns (and the client helper consumes). */
export interface UploadTicket {
  storageId: string;
  /** The shard that owns the file (the upload endpoints need it). */
  shard: string;
  /** Capability for the upload endpoints (`/api/storage/*`): multipart, proxy PUT and confirm. */
  token: string;
  /** The content is already stored and ready: nothing to upload. Only with `defineApp({ storage: { knownUploads: "skip" } })` (`KnownUploads`). */
  exists?: true;
  /** Single PUT: an absolute presigned URL (R2 S3 API) or a path on the Worker (proxy mode). */
  url?: string;
  method?: "PUT";
  /** Headers the PUT must carry exactly (they are signed). */
  headers?: Record<string, string>;
  /** Multipart: create / part URLs / complete go through `POST /api/storage/multipart`. */
  multipart?: { partSize: number };
  expiresAt: number;
}

export interface GetUrlOptions {
  /**
   * Seconds (default 3600, max 7 days) that the URL is good for, at least. The same file has the same URL for a twelfth of it (5 minutes
   * at least), so a browser that asks again finds it in its cache: ask for days for a page of photos. (With presigned R2 URLs, above 6 days
   * and 11 hours it may end up to 14 hours sooner: they last 7 days at most.) Who is subscribed to the query gets another in time, if
   * its `authorize` still lets it: the page loads the file again then, and a `<video>`, `<audio>` or PDF frame begins again. Keep the first URL
   * while it plays, or ask for longer than it does. A one-shot call may be given the value of a subscription, whose URL is good for that
   * twelfth at least (or half of `expiresIn`, if that is less).
   */
  expiresIn?: number;
  /** Served as an attachment with this file name. */
  download?: string;
}

export interface StorageReader {
  /** Short-lived URL of a ready file (null if unknown or not uploaded yet). Check permissions before calling. */
  getUrl(storageId: string, opts?: GetUrlOptions): string | null;
  getMetadata(storageId: string): FileMetadata | null;
}
export interface StorageWriter extends StorageReader {
  generateUploadUrl(opts?: UploadOptions): UploadTicket;
  /**
   * Deletes a file; the object goes on the next GC turn. One that a document names: `FileInUse`, or, with
   * `defineApp({ storage: { deleteInUse: "allow" } })`, it is deleted all the same (see `DeleteInUse`).
   */
  delete(storageId: string, opts?: DeleteFileOptions): void;
  /**
   * What the shard has of the bytes with this SHA-256 (hex): "kept", a file that was not deleted has them; "deleted", only files
   * that were, and whose object is not gone yet; null, neither. To know when bytes that must go are gone. (Where dozens of files with
   * them were deleted at once, "deleted" may come first although another has them still: ask again.)
   */
  stored(sha256: string): "kept" | "deleted" | null;
}

/** Signs object URLs. Synchronous: it runs inside queries and mutations. */
export interface FileSigner {
  readonly mode: "s3" | "proxy";
  putUrl(key: string, o: { storageId: string; token: string; shard: string; contentType?: string; size?: number; sha256?: string; now: number; expiresIn: number }): { url: string; headers: Record<string, string> };
  getUrl(key: string, o: { contentType?: string | null; download?: string; now: number; expiresIn: number }): string;
  /** Multipart part URL (the Worker hands these out after CreateMultipartUpload). */
  partUrl(key: string, o: { uploadId: string; partNumber: number; storageId: string; token: string; shard: string; now: number; expiresIn: number }): string;
}

export interface S3Config {
  /** Cloudflare account id (endpoint `https://<accountId>.r2.cloudflarestorage.com`). */
  accountId: string;
  bucket: string;
  credentials: SigV4Credentials;
  /** Override the endpoint (tests, jurisdictions: `<acct>.eu.r2.cloudflarestorage.com`). */
  endpoint?: string;
}

export const s3Endpoint = (c: S3Config): string => (c.endpoint ?? `https://${c.accountId}.r2.cloudflarestorage.com`).replace(/\/+$/, "");
export const s3ObjectUrl = (c: S3Config, key: string): string => `${s3Endpoint(c)}/${encodeURIComponent(c.bucket)}/${encodeKeyPath(key)}`;

/** Presigned R2 S3 URLs (presigning works only on `*.r2.cloudflarestorage.com`, not custom domains). */
export function s3Signer(c: S3Config): FileSigner {
  return {
    mode: "s3",
    putUrl(key, o) {
      const headers: Record<string, string> = {};
      if (o.contentType) headers["content-type"] = o.contentType;
      if (o.size !== undefined) headers["content-length"] = String(o.size);
      if (o.sha256) headers["x-amz-checksum-sha256"] = base64(hexToBytes(o.sha256));
      const url = presignUrl({ method: "PUT", url: s3ObjectUrl(c, key), headers, credentials: c.credentials, date: o.now, expiresIn: o.expiresIn });
      // content-length is set by fetch from the body; the others must be sent as signed.
      const send = { ...headers };
      delete send["content-length"];
      return { url, headers: send };
    },
    getUrl(key, o) {
      const u = new URL(s3ObjectUrl(c, key));
      // R2 answers these itself, so of the headers only these two can be chosen. Without a type (none in the ticket, and none
      // that the confirmation found: `markReady`) R2 sends the object's, which is not known here.
      const h = storedFileHeaders(o.contentType, o.download, { scripts: true });
      if (o.contentType) u.searchParams.set("response-content-type", h["content-type"]!);
      if (h["content-disposition"]) u.searchParams.set("response-content-disposition", h["content-disposition"]);
      return presignUrl({ method: "GET", url: u.toString(), credentials: c.credentials, date: o.now, expiresIn: o.expiresIn });
    },
    partUrl(key, o) {
      const u = new URL(s3ObjectUrl(c, key));
      u.searchParams.set("partNumber", String(o.partNumber));
      u.searchParams.set("uploadId", o.uploadId);
      return presignUrl({ method: "PUT", url: u.toString(), credentials: c.credentials, date: o.now, expiresIn: o.expiresIn });
    },
  };
}

/**
 * Proxy mode (no S3 credentials: `ember dev`, or a deployment that wants URLs on its own domain): uploads go to the
 * Worker (`/api/storage/put|part`, authorized by the upload token) and downloads to `/api/storage/get` with an
 * HMAC-signed, expiring query. `baseUrl` makes the URLs absolute (else they are paths on the deployment).
 */
export function proxySigner(o: { secret: string; baseUrl?: string; basePath?: string }): FileSigner {
  const base = `${(o.baseUrl ?? "").replace(/\/+$/, "")}${o.basePath ?? "/api/storage"}`;
  return {
    mode: "proxy",
    putUrl(_key, p) {
      const qs = new URLSearchParams({ shard: p.shard, id: p.storageId, token: p.token });
      const headers: Record<string, string> = {};
      if (p.contentType) headers["content-type"] = p.contentType;
      return { url: `${base}/put?${qs}`, headers };
    },
    getUrl(key, p) {
      const exp = Math.floor(p.now / 1000) + p.expiresIn;
      const ct = p.contentType ?? "";
      const dl = p.download ?? "";
      const qs = new URLSearchParams({ k: key, exp: String(exp) });
      if (ct) qs.set("ct", ct);
      if (dl) qs.set("dl", dl);
      qs.set("sig", proxyGetSignature(o.secret, key, exp, ct, dl));
      return `${base}/get?${qs}`;
    },
    partUrl(_key, p) {
      const qs = new URLSearchParams({ shard: p.shard, id: p.storageId, token: p.token, uploadId: p.uploadId, part: String(p.partNumber) });
      return `${base}/part?${qs}`;
    },
  };
}

/**
 * When a URL asked for at `now` is signed from and for how long: from the start of the window, for `ttl` and the window, so it
 * is the same for the whole window (a query's value stays the same, and a browser finds the file in its cache) and good for at least
 * `ttl` seconds after `now`. The window is a twelfth of `ttl`, and 5 minutes at least: those of an hour, 14 hours of 7 days.
 * `s3`: R2 signs for 7 days at most, so a URL that is asked for more than 6 days and 11 hours may end up to a window sooner.
 */
export function signedWindow(now: number, ttl: number = DEFAULT_URL_TTL_S, s3 = false): { from: number; seconds: number; window: number } {
  const seconds = Math.max(1, Math.min(S3_MAX_TTL_S, Math.floor(ttl)));
  const window = Math.max(URL_TIME_WINDOW_MS / 1000, Math.floor(seconds / 12));
  return { from: Math.floor(now / 1000 / window) * window * 1000, seconds: s3 ? Math.min(S3_MAX_TTL_S, seconds + window) : seconds + window, window };
}

/** A signed URL that a query was given, as its read set says it (`ReadSetEntry.signed`). In ms. */
export interface SignedRead {
  /** When it was asked for. */
  at: number;
  /** The start of its window: whoever asked since then got this very URL. */
  from: number;
  /**
   * From then on nobody else gets a value with it, and who has one gets another: a window before it ends, or half of `expiresIn` if that is
   * less. A window has passed by then, so the next URL is another one, good for `expiresIn` from there: however short that is, a value is
   * made again once in a window at most.
   */
  due: number;
  /** As long before `due`: made again from here on when another one has to be, so that those that end close together share a turn. */
  early: number;
}
export function signedRead(now: number, ttl: number = DEFAULT_URL_TTL_S, s3 = false): SignedRead {
  const { from, seconds, window } = signedWindow(now, ttl, s3);
  const until = from + seconds * 1000;
  const before = Math.min(window, Math.max(1, Math.floor(ttl)) / 2) * 1000;
  return { at: now, from, due: until - before, early: until - 2 * before };
}

/** `Cache-Control` of a file served by a signed URL that ends at `exp` (seconds): its bytes never change, so for the whole hours left, and one at least. */
export const signedCacheControl = (exp: number, now: number): string => `private, max-age=${Math.max(1, Math.floor((exp - now / 1000) / 3600)) * 3600}, immutable`;

export const proxyGetSignature = (secret: string, key: string, exp: number, ct: string, dl: string): string =>
  hex(hmacSha256(secret, `ember-get\n${key}\n${exp}\n${ct}\n${dl}`));

/**
 * The token of an upload's ticket says which shard gave it, to who has the secret: `<random>.<signature>`. The Worker knows from it that the
 * shard is there and let the caller upload, before it reaches the shard (`defineApp({ admitShard })`, #1043).
 */
const signedToken = (secret: string, shard: string, id: string, random: string): string => `${random}.${hex(hmacSha256(secret, `ember-upload\n${shard}\n${id}\n${random}`))}`;
/** Whether `token` is of a ticket that `shard` gave for the file `id`. `secrets`: this generation's and those before. */
export function isUploadToken(secrets: readonly string[], shard: string, id: string, token: string): boolean {
  const at = token.indexOf(".");
  return at > 0 && secrets.some((s) => sameToken(signedToken(s, shard, id, token.slice(0, at)), token));
}

export function contentDisposition(name: string): string {
  const ascii = name.replace(/[^\x20-\x7e]|["\\]/g, "_");
  return `attachment; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(name)}`;
}

/**
 * The types a browser may show by a stored file's URL: raster images, audio, video, PDF and plain text. None of them runs
 * a script of its own there. Any other type (HTML, SVG, XML, a type nobody has heard of) is sent as a download.
 */
const INLINE_TYPES: ReadonlySet<string> = new Set([
  ...["png", "jpeg", "jpg", "gif", "webp", "avif", "apng", "bmp", "heic", "heif", "tiff", "x-icon", "vnd.microsoft.icon"].map((x) => `image/${x}`),
  ...["mpeg", "mp3", "mp4", "x-m4a", "aac", "ogg", "opus", "wav", "x-wav", "wave", "webm", "flac"].map((x) => `audio/${x}`),
  ...["mp4", "x-m4v", "webm", "ogg", "quicktime"].map((x) => `video/${x}`),
  "application/pdf",
  "text/plain",
]);
/** One `type/subtype` with its parameters. A list of types, or anything else a browser could read in another way, is none. */
const MEDIA_TYPE = /^([\w!#$&^.+-]+\/[\w!#$&^.+-]+)(?:[ \t]*;[ \t]*[\w!#$&^.+-]+=(?:[\w!#$&^.+-]+|"[\w !#$&^.+:/=-]*"))*[ \t]*;?$/;
/** The types a browser runs as a script (every JavaScript type of the MIME Sniffing standard). */
const SCRIPT_TYPE = /^(?:text|application)\/(?:x-)?(?:java|ecma|j|live)script[\d.]*$/;
/** What a header's value cannot carry. */
const NOT_IN_A_HEADER = /[^\t\x20-\x7e\x80-\xff]/;
/** The type of an object that was stored without one. */
const UNTYPED = "application/octet-stream";
const isType = (x: unknown): x is string => typeof x === "string" && x.length <= 255 && !NOT_IN_A_HEADER.test(x);

/** For every answer of a route that serves stored files, errors included. `media-src`: a video or a sound opened by its URL. */
export const STORED_FILE_POLICY: Readonly<Record<string, string>> = Object.freeze({
  "x-content-type-options": "nosniff",
  "content-security-policy": "default-src 'none'; media-src 'self'; sandbox",
});

/**
 * The headers a stored file is served with: its type was chosen by whoever uploaded it, and the page that a browser makes
 * of it would be on the server's own origin. `download`: the name to save it under, which makes any type a download.
 * A `<script src>` runs a download too, so a JavaScript type is not repeated, unless `scripts`: for a route whose
 * scripts are not its users' (an app's bundles), or for an answer from another origin than the server's.
 */
export function storedFileHeaders(contentType: string | null | undefined, download?: string, o: { scripts?: boolean } = {}): Record<string, string> {
  const type = (contentType ?? "").trim();
  const essence = MEDIA_TYPE.exec(type)?.[1]?.toLowerCase();
  const disposition = download ? contentDisposition(download) : essence && INLINE_TYPES.has(essence) ? null : "attachment";
  return {
    ...STORED_FILE_POLICY,
    "content-type": essence && (o.scripts || !SCRIPT_TYPE.test(essence)) ? type : "application/octet-stream",
    ...(disposition ? { "content-disposition": disposition } : {}),
  };
}

// ------------------------------------------------------------------------------------------------ keys

function b64url(s: string): string {
  return base64(new TextEncoder().encode(s)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function unb64url(s: string): string {
  const b = atob(s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4));
  return new TextDecoder().decode(Uint8Array.from(b, (c) => c.charCodeAt(0)));
}

export const fileKey = (shard: string, sha256: string): string => `f/${b64url(shard)}/${sha256}`;
/** A blob's object (blobs.ts): its own, whatever its content, so no other write ever shares it. */
export const blobKey = (shard: string, id: string): string => `b/${b64url(shard)}/${id}`;
/** The object of an imported body: another one for each upload, as its id may have had a row before (docs/design/blob-fields.md §7). */
export const newImportKey = (shard: string, id: string): string => `${blobKey(shard, id)}/${hex(crypto.getRandomValues(new Uint8Array(16)))}`;
/** The body behind an object key, only when it is exactly what `blobKey` or `newImportKey` gives. */
export function parseBlobKey(key: string): { shard: string; id: string; imported: boolean } | null {
  const m = /^b\/([A-Za-z0-9_-]+)\/([^/]+)(\/[0-9a-f]{32})?$/.exec(key);
  if (!m || !STORAGE_ID_RE.test(m[2]!)) return null;
  try {
    const at = { shard: unb64url(m[1]!), id: m[2]!, imported: m[3] !== undefined };
    return blobKey(at.shard, at.id) + (m[3] ?? "") === key ? at : null;
  } catch {
    return null;
  }
}
/** Under it, an empty object for each restore of the shard (runtime blobs.ts): `<nonce>`, never the form of an id. */
export const restoresPrefix = (shard: string): string => `b/${b64url(shard)}/_restored/`;
/** The files of a shard's old rows are under it (`.retain()`, cold.ts): `<table>/<uuid>.ndjson.gz`. */
export const coldPrefix = (shard: string): string => `c/${b64url(shard)}/`;
export const tmpKey = (shard: string, storageId: string): string => `t/${b64url(shard)}/${storageId}`;

/** `{ shard, kind, rest }` of an Ember object key, or null for foreign keys. */
export function parseFileKey(key: string): { shard: string; kind: "f" | "t"; rest: string } | null {
  const m = /^([ft])\/([A-Za-z0-9_-]+)\/(.+)$/.exec(key);
  if (!m) return null;
  try {
    return { kind: m[1] as "f" | "t", shard: unb64url(m[2]!), rest: m[3]! };
  } catch {
    return null;
  }
}

const SHA_RE = /^[0-9a-f]{64}$/;

/**
 * The owner of an object key Ember writes (`f/<shard>/<sha256>`, `t/<shard>/<storageId>`), only when the key is
 * exactly what `fileKey`/`tmpKey` produce for that shard; null for anything else (foreign objects, odd encodings),
 * which the orphan sweep never touches.
 */
export function emberObjectKey(key: string): { shard: string; kind: "f" | "t" } | null {
  const p = parseFileKey(key);
  if (!p) return null;
  if (p.kind === "f" ? !SHA_RE.test(p.rest) || fileKey(p.shard, p.rest) !== key : !STORAGE_ID_RE.test(p.rest) || tmpKey(p.shard, p.rest) !== key) return null;
  return { shard: p.shard, kind: p.kind };
}

/** @internal */
export function randomToken(): string {
  const b = new Uint8Array(24);
  crypto.getRandomValues(b);
  return hex(b);
}

/** @internal */
export function newStorageId(now: number): string {
  const b = new Uint8Array(16);
  crypto.getRandomValues(b);
  let i = 0;
  // Secure randomness (ids double as part of upload capabilities), not the mutation's seeded random.
  return `${STORAGE_ID_PREFIX}_${ulid(now, () => b[i++ % 16]! / 256)}`;
}

// ------------------------------------------------------------------------------------------------ file fields

/** True if any file can live in a value of this shape. */
export function shapeHasFiles(shape: Shape): boolean {
  switch (shape.kind) {
    case "file":
      return true;
    case "object":
      return Object.values(shape.fields).some((f) => shapeHasFiles(f.shape));
    case "array":
      return shapeHasFiles(shape.item);
    case "record":
      return shapeHasFiles(shape.value);
    case "union":
      return shape.members.some(shapeHasFiles);
    default:
      return false;
  }
}

/** Every file id in `value` (with multiplicity). Inside unions only strings shaped like storage ids count. */
export function collectFiles(shape: Shape, value: unknown, out: string[] = [], inUnion = false): string[] {
  if (value === undefined || value === null) return out;
  switch (shape.kind) {
    case "file":
      if (typeof value === "string" && (!inUnion || isStorageId(value))) out.push(value);
      break;
    case "object":
      if (typeof value === "object" && !Array.isArray(value))
        for (const [k, f] of Object.entries(shape.fields)) collectFiles(f.shape, (value as Record<string, unknown>)[k], out, inUnion);
      break;
    case "array":
      if (Array.isArray(value)) for (const x of value) collectFiles(shape.item, x, out, inUnion);
      break;
    case "record":
      if (typeof value === "object" && !Array.isArray(value)) for (const x of Object.values(value as object)) collectFiles(shape.value, x, out, inUnion);
      break;
    case "union": {
      // A value may match several members: count each distinct id once per position.
      const seen = new Map<string, number>();
      for (const m of shape.members) {
        const local: string[] = [];
        collectFiles(m, value, local, true);
        const counts = new Map<string, number>();
        for (const id of local) counts.set(id, (counts.get(id) ?? 0) + 1);
        for (const [id, n] of counts) seen.set(id, Math.max(seen.get(id) ?? 0, n));
      }
      for (const [id, n] of seen) for (let i = 0; i < n; i++) out.push(id);
      break;
    }
  }
  return out;
}

const flatMembers = (s: Shape): Shape[] => (s.kind === "union" ? s.members.flatMap(flatMembers) : [s]);

/**
 * Where `collectFiles` would read text of a `text` value as a file reference if the value were read as `text | files`:
 * the path of a position where `files` has a `v.file()` and `text` has text it does not count itself (`v.string()`,
 * `v.id()`, `v.any()`, a literal shaped like a storage id). `""` is the value itself; undefined: nowhere. It follows
 * `collectFiles`: a record's value is read at every key of an object, and the other way round.
 */
export function textReadAsFile(text: Shape, files: Shape): string | undefined {
  if (!shapeHasFiles(files)) return undefined;
  const ts = flatMembers(text);
  const fs = flatMembers(files);
  // `any` beside a `v.file()` counts the value itself already; what it holds deeper, never.
  const counted = ts.some((s) => s.kind === "file");
  if (ts.some((s) => s.kind === "any") && !(counted && fs.every((s) => s.kind === "file" || !shapeHasFiles(s)))) return "";
  if (fs.some((s) => s.kind === "file") && !counted) {
    if (ts.some((s) => s.kind === "string" || s.kind === "id" || (s.kind === "literal" && isStorageId(s.value)))) return "";
  }
  const deeper = (a: Shape[], b: Shape[], at: string): string | undefined => {
    if (!a.length || !b.length) return undefined;
    const sub = textReadAsFile({ kind: "union", members: a }, { kind: "union", members: b });
    return sub === undefined ? undefined : `${at}${sub}`;
  };
  const items = (l: Shape[]) => l.flatMap((s) => (s.kind === "array" ? [s.item] : []));
  const values = (l: Shape[]) => l.flatMap((s) => (s.kind === "record" ? [s.value] : []));
  const at = (l: Shape[], k: string) => [...values(l), ...l.flatMap((s) => (s.kind === "object" && Object.hasOwn(s.fields, k) ? [s.fields[k]!.shape] : []))];
  const keys = new Set([...ts, ...fs].flatMap((s) => (s.kind === "object" ? Object.keys(s.fields) : [])));
  let found = deeper(items(ts), items(fs), "[]");
  for (const k of keys) found ??= deeper(at(ts, k), at(fs, k), `.${k}`);
  return found ?? deeper(values(ts), values(fs), ".*");
}

/**
 * The file positions `collectFiles` reads in a value, as a shape without everything that never counts. `loose`: under
 * a union, where only text shaped like a storage id counts.
 */
type FileReads =
  | { kind: "file"; loose: boolean }
  | { kind: "object"; fields: ReadonlyMap<string, FileReads> }
  | { kind: "array" | "record"; of: FileReads }
  | { kind: "union"; members: readonly FileReads[] };

/** What `shape` reads in a value of one of the `held` types (their positions that hold no text are left out). */
function fileReads(shape: Shape, held: readonly Shape[], loose = false): FileReads | undefined {
  if (!held.length || !shapeHasFiles(shape)) return undefined;
  const any = held.filter((s) => s.kind === "any");
  const values = held.flatMap((s) => (s.kind === "record" ? flatMembers(s.value) : []));
  switch (shape.kind) {
    case "file":
      return held.some((s) => s.kind === "string" || s.kind === "id" || s.kind === "file" || s.kind === "any" || (s.kind === "literal" && isStorageId(s.value))) ? { kind: "file", loose } : undefined;
    case "array": {
      const of = fileReads(shape.item, [...any, ...held.flatMap((s) => (s.kind === "array" ? flatMembers(s.item) : []))], loose);
      return of && { kind: "array", of };
    }
    case "record": {
      // Every value of an object too: over its fields together, as `collectFiles` reads whatever key is there.
      const of = fileReads(shape.value, [...any, ...values, ...held.flatMap((s) => (s.kind === "object" ? Object.values(s.fields).flatMap((f) => flatMembers(f.shape)) : []))], loose);
      return of && { kind: "record", of };
    }
    case "object": {
      const fields = new Map<string, FileReads>();
      for (const [k, f] of Object.entries(shape.fields)) {
        const at = fileReads(f.shape, [...any, ...values, ...held.flatMap((s) => (s.kind === "object" && Object.hasOwn(s.fields, k) ? flatMembers(s.fields[k]!.shape) : []))], loose);
        if (at) fields.set(k, at);
      }
      return fields.size ? { kind: "object", fields } : undefined;
    }
    case "union": {
      // A union counts the most any member does, so a member that reads no more than another one adds nothing.
      const members: FileReads[] = [];
      for (const m of flatMembers(shape)) {
        const r = fileReads(m, held, true);
        if (!r || members.some((x) => readsWithin(r, x))) continue;
        members.splice(0, members.length, ...members.filter((x) => !readsWithin(x, r)), r);
      }
      return members.length > 1 ? { kind: "union", members } : members[0];
    }
    default:
      return undefined;
  }
}

/** Whether `a` counts no reference of a value that `b` does not count as often. */
function readsWithin(a: FileReads, b: FileReads): boolean {
  if (a.kind === "union") return a.members.every((m) => readsWithin(m, b));
  if (b.kind === "union") return b.members.some((m) => readsWithin(a, m));
  if (a.kind === "file") return b.kind === "file" && (a.loose || !b.loose);
  if (a.kind === "object") return b.kind === "object" && [...a.fields].every(([k, x]) => b.fields.has(k) && readsWithin(x, b.fields.get(k)!));
  return a.kind === b.kind && readsWithin(a.of, (b as typeof a).of);
}

/**
 * Whether some value stored as `from` may hold other file references when it is read as `to` (`collectFiles`): the
 * types' file positions are compared, for each member of `from`, where a value of that member can hold text. False is
 * exact: every value counts the same. True may be a false alarm (the caller then compares the documents themselves).
 */
export function fileRefsMayDiffer(from: Shape, to: Shape): boolean {
  return flatMembers(from).some((held) => {
    const [a, b] = [fileReads(from, [held]), fileReads(to, [held])];
    if (!a || !b) return a !== b;
    // Text a plain `v.file()` counted is the id of a stored file, which a union counts too: `to` may be looser.
    return !(readsWithin(b, a) && readsWithin(loosened(a), loosened(b)));
  });
}
const loosened = (r: FileReads): FileReads => {
  if (r.kind === "file") return { kind: "file", loose: true };
  if (r.kind === "object") return { kind: "object", fields: new Map([...r.fields].map(([k, x]) => [k, loosened(x)])) };
  return r.kind === "union" ? { kind: "union", members: r.members.map(loosened) } : { kind: r.kind, of: loosened(r.of) };
};

// ------------------------------------------------------------------------------------------------ store

type Exec = (sql: string, ...params: SqlValue[]) => SqlRow[];

/**
 * What storing bytes that the shard has already gives: "shared", the id of the file that has them; "unique", an id of
 * its own each time, as Convex does, with its own `_creationTime` and content type. The object in R2 is one either way,
 * and goes with the last file that has it.
 */
export type FileIds = "shared" | "unique";

/**
 * What the collector does with a stored file that no `v.file()` field names: "collect", deletes it after the grace period; "keep",
 * leaves it until `ctx.storage.delete`, as Convex does. Uploads that failed, or that nobody finished, go either way.
 */
export type UnreferencedFiles = "collect" | "keep";
/** What a ticket of `generateUploadUrl({ sha256 })` says for bytes that the shard has (`defineApp({ storage: { knownUploads } })`). */
export type KnownUploads = "send" | "skip";

/**
 * What `ctx.storage.delete` does with a file that a `v.file()` field names: "refuse", it throws `FileInUse`; "allow", it deletes the
 * file, as Convex does. The documents keep the id, which names nothing from then on: `getUrl`, `getMetadata` and `get` answer null, also
 * in the rest of the same transaction, and another delete throws `FileNotFound`. Such documents can be written as any other, and others may get the id.
 */
export type DeleteInUse = "refuse" | "allow";

export interface FileStoreOptions {
  /** This shard's name (`<kind>:<key>`): the object key prefix. */
  shard: () => string | null;
  signer?: FileSigner | null;
  /** Grace before an unreferenced file is collected (default 24 h). */
  gcGraceMs?: number;
  urlTtlSeconds?: number;
  /** `defineApp({ storage: { fileIds } })` (default "shared"). */
  fileIds?: FileIds;
  /** `defineApp({ storage: { unreferenced } })` (default "collect"). */
  unreferenced?: UnreferencedFiles;
  /** `defineApp({ storage: { knownUploads } })` (default "send"). */
  knownUploads?: KnownUploads;
  /** `defineApp({ storage: { deleteInUse } })` (default "refuse"). */
  deleteInUse?: DeleteInUse;
  /**
   * With "allow", called for each `delete` that found a file, and whether documents named it, and for each that found none. Before its
   * transaction ends, which may still roll back.
   */
  onDelete?: (id: string, found: "named" | "unnamed" | "none") => void;
  /**
   * Called with the files whose `getUrl` or `getMetadata` a query may now see answer otherwise: confirmed, refused, deleted, or taken by
   * the collector. In the transaction of that write, which may still roll back. No document says it, so whoever keeps the answers of
   * queries runs those again that read one of them (they are in the read set, `_files` by id).
   */
  onChange?: (ids: readonly string[]) => void;
  /** The most bytes of `v.blob()` bodies that may wait for their copy (default `BLOB_BACKLOG_BYTES`). Tests lower it. */
  blobBacklogBytes?: number;
  /** What waits for its copy, shared by the engine, which writes it, and the shard, which copies it. */
  blobBacklog?: BlobBacklog;
  /** How long a body stays once no document holds it (default `BLOB_GRACE_MS`). */
  blobGraceMs?: number;
  /** Signs the URLs of bodies; null: there is no bucket. */
  blobUrls?: BlobUrls | null;
  /** Signs the tokens of uploads (`isUploadToken`). Without it they are random alone. */
  ticketSecret?: string;
  /**
   * How often documents name the file `id`, read from the documents; null: there are too many to read for one file. Asked while an import
   * is open, when `refcount` does not say it (import-window.ts). Without it, no file goes for want of a reference until the import ends.
   */
  countRefs?: (id: string) => number | null;
  /**
   * Called before every statement that may write `_files` (the shard drops its cached next GC time: `armAlarm`). A
   * write that is later rolled back still calls it (a spurious re-read, never a missed one).
   */
  onWrite?: () => void;
}

export interface FileRow {
  id: string;
  sha256: string | null;
  size: number | null;
  contentType: string | null;
  refcount: number;
  state: FileState;
  key: string;
  etag: string | null;
  token: string;
  multipart: boolean;
  createdAt: number;
  zeroSince: number | null;
}

const toRow = (r: SqlRow): FileRow => ({
  id: r.id as string,
  sha256: (r.sha256 as string | null) ?? null,
  size: r.size === null || r.size === undefined ? null : Number(r.size),
  contentType: (r.content_type as string | null) ?? null,
  refcount: Number(r.refcount),
  state: r.state as FileState,
  key: r.key as string,
  etag: (r.etag as string | null) ?? null,
  token: r.token as string,
  multipart: Number(r.multipart) === 1,
  createdAt: Number(r.created_at),
  zeroSince: r.zero_since === null || r.zero_since === undefined ? null : Number(r.zero_since),
});

export const fileMetadata = (r: FileRow): FileMetadata => ({ _id: r.id, _creationTime: r.createdAt, storageId: r.id, sha256: r.sha256, size: r.size, contentType: r.contentType, state: r.state, createdAt: r.createdAt });

const err = (code: EmberErrorCode, message: string) => new EmberError(code, message);

/**
 * `_files` operations over an exec function (the engine's transaction-counting exec, or a raw driver). All
 * synchronous; the caller owns the transaction.
 */
export class FileStore {
  /** Statements that may write `_files` go through `write` (it calls `onWrite` first); reads use `exec`. */
  private readonly write: Exec;
  constructor(
    private readonly exec: Exec,
    readonly options: FileStoreOptions,
  ) {
    const onWrite = options.onWrite;
    this.write = onWrite
      ? (sql, ...p) => {
          onWrite();
          return exec(sql, ...p);
        }
      : exec;
  }

  static ofDriver(driver: SqlDriver, options: FileStoreOptions): FileStore {
    return new FileStore((sql, ...p) => driver.exec(sql, ...p).rows, options);
  }

  static ensureTable(driver: SqlDriver): void {
    for (const s of FILES_DDL) driver.exec(s);
  }

  get graceMs(): number {
    return this.options.gcGraceMs ?? DEFAULT_GC_GRACE_MS;
  }

  /**
   * How long an unreferenced *pending* upload is kept: never less than its ticket stays usable (URL TTL plus the
   * signing window), so a slow upload is not collected mid-flight when the grace period is shorter than the TTL.
   * Explicitly deleted rows (`zero_since = 0`) only wait for the grace period.
   */
  get pendingHoldMs(): number {
    return Math.max(this.graceMs, (this.options.urlTtlSeconds ?? DEFAULT_URL_TTL_S) * 1000 + URL_TIME_WINDOW_MS);
  }

  /** SQL for the moment a row with refcount 0 becomes collectable (binds: pendingHoldMs, graceMs). */
  private static readonly DUE_AT = `"zero_since" + (CASE WHEN "state" = 'pending' AND "zero_since" > 0 THEN ? ELSE ? END)`;

  private shardName(): string {
    const s = this.options.shard();
    if (!s) throw err("StorageError", "storage: this shard's name is not known yet");
    return s;
  }

  private signer(): FileSigner {
    if (!this.options.signer) throw err("StorageError", "storage is not configured (no EMBER_FILES bucket binding)");
    return this.options.signer;
  }

  /** The file `id`; null too for the id of a blob (blobs.ts), which is no file for anything here. */
  get(id: string): FileRow | null {
    if (typeof id !== "string") return null;
    const r = this.exec(`SELECT * FROM ${q(FILES_TABLE)} WHERE "id" = ?`, id)[0];
    return r && !BLOB_STATES.includes(r.state as string) ? toRow(r) : null;
  }

  /** `get`, without a file that was deleted and waits for its GC turn: with `deleteInUse: "refuse"` such a file is still served until then. */
  live(id: string): FileRow | null {
    const r = this.get(id);
    return r && !this.isDeleted(r) ? r : null;
  }

  private isDeleted(r: FileRow): boolean {
    return r.refcount === 0 && r.zeroSince === 0 && (this.options.deleteInUse === "allow" || this.wasDeleted(r.id));
  }

  /** `wasDeleted` for one id. */
  wasDeleted(id: string): boolean {
    return this.exec(`SELECT 1 AS x WHERE ${wasDeleted("?")}`, id).length > 0;
  }

  /** The uploads that wait for the object at `key`. (Its ready files may be thousands.) */
  pendingAt(key: string): FileRow[] {
    return this.exec(`SELECT * FROM ${q(FILES_TABLE)} WHERE "key" = ? AND "state" = 'pending' ORDER BY "created_at"`, key).map(toRow);
  }

  /** (A file's own token may be from before they were signed, from an action's `store`, or signed by a secret that is gone since.) */
  private ticketToken(shard: string, id: string, token: string): string {
    const { ticketSecret } = this.options;
    return ticketSecret ? signedToken(ticketSecret, shard, id, token.split(".")[0]!) : token;
  }

  generateUploadUrl(opts: UploadOptions = {}, now: number): UploadTicket {
    const o = checkUploadOptions(opts);
    const shard = this.shardName();
    const signer = this.signer();
    const ttl = this.options.urlTtlSeconds ?? DEFAULT_URL_TTL_S;
    const multipart = !!o.multipart || (o.size !== undefined && o.size > MAX_SINGLE_PUT);
    if (o.sha256 && this.options.knownUploads === "skip") {
      // Only a ready copy is reused (a pending one is not, and is not worth reading).
      const same = this.readyOf(o.sha256);
      if (same) {
        // (A new file without a type: as one that `store` gets, whose object has the type of another.)
        const r = this.again(same, o.contentType ?? UNTYPED, now, o.collect);
        return { storageId: r.id, shard, token: this.ticketToken(shard, r.id, r.token), exists: true, expiresAt: now + ttl * 1000 };
      }
    }
    const id = newStorageId(now);
    const token = this.ticketToken(shard, id, randomToken());
    // Straight to the key of its content only where nothing else of this shard has that key or waits for it. Else through t/, where what lies
    // there is what this client sent: the confirmation hashes that, and keeps the one object. (Nor is an object overwritten that is being deleted.)
    const at = o.sha256 && !multipart ? fileKey(shard, o.sha256) : null;
    const direct = at !== null && !(this.options.knownUploads === "skip" ? this.isDeleting(at) : this.isTaken(at));
    const key = direct ? fileKey(shard, o.sha256!) : tmpKey(shard, id);
    this.write(
      `INSERT INTO ${q(FILES_TABLE)} ("id", "sha256", "size", "content_type", "refcount", "state", "key", "token", "multipart", "created_at", "updated_at", "zero_since") VALUES (?, ?, ?, ?, 0, 'pending', ?, ?, ?, ?, ?, ?)`,
      id, o.sha256 ?? null, o.size ?? null, o.contentType ?? null, key, token, multipart ? 1 : 0, now, now, since(now),
    );
    this.mark(id, o.collect);
    const ticket: UploadTicket = { storageId: id, shard, token, expiresAt: now + ttl * 1000 };
    if (multipart) ticket.multipart = { partSize: DEFAULT_PART_SIZE };
    else {
      const put = signer.putUrl(key, {
        storageId: id,
        token,
        shard,
        now,
        expiresIn: ttl,
        ...(o.contentType ? { contentType: o.contentType } : {}),
        ...(o.size !== undefined ? { size: o.size } : {}),
        // (Also through t/: R2 then says what was sent, and the confirmation does not read it.)
        ...(o.sha256 ? { sha256: o.sha256 } : {}),
      });
      ticket.url = put.url;
      ticket.method = "PUT";
      ticket.headers = put.headers;
    }
    return ticket;
  }

  getUrl(id: string, opts: GetUrlOptions = {}, now: number): string | null {
    const r = this.live(id);
    if (!r || r.state !== "ready") return null;
    const signer = this.signer();
    const { from, seconds } = signedWindow(now, opts.expiresIn ?? this.options.urlTtlSeconds, signer.mode === "s3");
    return signer.getUrl(r.key, { contentType: r.contentType, ...(opts.download ? { download: opts.download } : {}), now: from, expiresIn: seconds });
  }

  /** What a read set says of the URL that `getUrl` gives for the same arguments. */
  signedRead(opts: GetUrlOptions = {}, now: number): SignedRead {
    return signedRead(now, opts.expiresIn ?? this.options.urlTtlSeconds, this.signer().mode === "s3");
  }

  getMetadata(id: string): FileMetadata | null {
    const r = this.live(id);
    return r && (r.state === "ready" || r.state === "pending") ? fileMetadata(r) : null;
  }

  delete(id: string, now: number, opts: DeleteFileOptions = {}): void {
    if (opts.only !== undefined) {
      if (opts.only !== "abandoned") throw err("ValidationError", 'ctx.storage.delete: only must be "abandoned"');
      const taken = this.takeBack(id, now, ` AND EXISTS (SELECT 1 FROM "_files_collect" AS c WHERE c."id" = ${q(FILES_TABLE)}."id" AND c."until_named" = 1)`);
      // (With "refuse" it is served until its GC turn, which says it.)
      if (taken && this.options.deleteInUse === "allow") this.options.onChange?.([id]);
      return;
    }
    const inUse: unknown = opts?.inUse;
    if (inUse !== undefined && inUse !== "refuse") throw err("ValidationError", `ctx.storage.delete: inUse must be "refuse" (got ${JSON.stringify(inUse) ?? String(inUse)}); to delete files that documents name, defineApp({ storage: { deleteInUse: "allow" } })`);
    const allow = this.options.deleteInUse === "allow";
    const r = this.get(id);
    const gone = !r || r.state === "deleting" || (allow && this.isDeleted(r));
    if (gone) {
      if (!allow || inUse === "refuse") return;
      this.options.onDelete?.(id, "none");
      throw err("FileNotFound", `File ${id} does not exist in this shard (or was deleted)`);
    }
    if (!allow || inUse === "refuse") {
      const refs = this.refsOf(r, this.openImport());
      if (refs === null) throw err("StorageError", `File ${id} cannot be deleted now: an import into this shard has not ended, and it has too many documents to read for whether one names the file. Try again once it has ended (contracts.md "Files", "While an import is open")`);
      if (refs > 0) throw err("FileInUse", `File ${id} is referenced by ${refs} document field(s)`);
    }
    // zero_since = 0: due on the next GC turn, grace or not.
    this.write(`UPDATE ${q(FILES_TABLE)} SET "refcount" = 0, "zero_since" = 0, "updated_at" = ? WHERE "id" = ?`, now, id);
    if (!allow) return;
    this.write(`INSERT INTO "_files_deleted" ("id", "at") VALUES (?, ?) ON CONFLICT ("id") DO NOTHING`, id, now);
    this.options.onDelete?.(id, r.refcount > 0 ? "named" : "unnamed");
    this.options.onChange?.([id]);
  }

  /** The import that is open: until it ends, the counts are not what the documents say. */
  openImport(): OpenImport | null {
    return openImport(this.exec);
  }

  /** The references of `r`: its count, or, while an import is open, what the documents say; null: nobody can tell now. */
  private refsOf(r: FileRow, open: OpenImport | null): number | null {
    return open ? (this.options.countRefs?.(r.id) ?? null) : r.refcount;
  }

  /** `StorageWriter.stored`. */
  stored(sha256: string): "kept" | "deleted" | null {
    const sha = String(sha256).toLowerCase();
    // There may be more files with the content than a transaction may read, in any state. So: the first few; then a deleted one, by the
    // index of those; and with none of them, the first that has bytes is one that was not deleted.
    const of = `FROM ${q(FILES_TABLE)} WHERE "sha256" = ?`;
    const has = `"state" IN ('pending', 'ready')`;
    const r = this.exec(
      `SELECT CASE WHEN EXISTS (SELECT 1 FROM (SELECT "state", "zero_since" ${of} LIMIT ${COPIES_SEEN}) WHERE ${has} AND "zero_since" IS NOT 0) THEN 'kept' ` +
        `WHEN EXISTS (SELECT 1 ${of} AND ${GONE}) THEN 'deleted' WHEN EXISTS (SELECT 1 ${of} AND ${has}) THEN 'kept' END AS x`,
      sha, sha, sha,
    )[0]!;
    return r.x as "kept" | "deleted" | null;
  }

  /** Records how a new file is collected (`CollectFile`). */
  private mark(id: string, collect: CollectFile | undefined): void {
    if (collect !== undefined) this.write(`INSERT INTO "_files_collect" ("id", "until_named") VALUES (?, ?) ON CONFLICT ("id") DO NOTHING`, id, collect === "abandoned" ? 1 : 0);
  }

  /**
   * Applies refcount deltas (same transaction as the document write). A new reference needs a live file; with `deleteInUse: "allow"`, or
   * one that was deleted. A file that was deleted with "allow" keeps its count of 0, whoever names it or lets it go.
   */
  adjust(deltas: Map<string, number>, now: number): void {
    const allow = this.options.deleteInUse === "allow";
    for (const [id, d] of deltas) {
      if (!d) continue;
      if (d > 0) {
        const r = this.write(
          `UPDATE ${q(FILES_TABLE)} SET "refcount" = "refcount" + ?, "zero_since" = NULL, "updated_at" = ? WHERE "id" = ? AND "state" IN ('pending', 'ready') AND ${allow ? `NOT ("zero_since" IS 0 AND "refcount" = 0)` : `("zero_since" IS NOT 0 OR NOT ${wasDeleted(`${q(FILES_TABLE)}."id"`)})`} RETURNING "refcount"`,
          d, now, id,
        );
        if (!r.length && allow && this.namesDeleted(id, now)) continue;
        if (!r.length) throw err("FileNotFound", `File ${id} does not exist in this shard (or was deleted)`);
        // Named for the first time (or once more after it was let go): it is no abandoned file.
        if (Number(r[0]!.refcount) === d) this.write(`DELETE FROM "_files_collect" WHERE "id" = ? AND "until_named" = 1`, id);
      } else {
        this.write(
          `UPDATE ${q(FILES_TABLE)} SET "refcount" = max(0, "refcount" + ?), "zero_since" = CASE WHEN "refcount" + ? <= 0 THEN ? ELSE "zero_since" END, "updated_at" = ? WHERE "id" = ? AND NOT ("refcount" = 0 AND "zero_since" IS 0)`,
          d, d, since(now), now, id,
        );
        // A document named it, also where the release that wrote that document did not know the marks.
        this.write(`DELETE FROM "_files_collect" WHERE "id" = ? AND "until_named" = 1`, id);
      }
    }
  }

  /** Whether `id`, which a document is about to name, is that of a file that was deleted. One that this shard never had is no such id. */
  private namesDeleted(id: string, now: number): boolean {
    if (this.wasDeleted(id)) return true;
    // Deleted before the app said "allow", and still here: written down now, as nothing else would say it once the row is gone.
    const r = this.get(id);
    if (!r || (r.state !== "ready" && r.state !== "pending")) return false;
    this.write(`INSERT INTO "_files_deleted" ("id", "at") VALUES (?, ?)`, id, now);
    return true;
  }

  // -------------------------------------------------------------------- runtime (Shard RPC) side

  /**
   * The pending upload behind (id, token); throws on a bad token. `token: null` = trusted caller. The random part says which
   * upload it is: a ticket for a file that is there is signed anew. That part alone is no signed ticket's token.
   */
  uploadTarget(id: string, token: string | null): FileRow {
    const r = this.get(id);
    const isOf = (own: string, t: string) => sameToken(own, t) || (t.includes(".") && sameToken(own.split(".")[0]!, t.split(".")[0]!));
    if (!r || (token !== null && !isOf(r.token, token))) throw err("FileNotFound", `Upload ${id} not found`);
    return r;
  }

  /** Throws StorageError (retry later) while a GC turn is deleting the object behind `key`. */
  private notBeingDeleted(key: string): void {
    if (this.isDeleting(key)) throw err("StorageError", OBJECT_BUSY);
  }

  /**
   * `info.contentType`: the type of the object that was confirmed, for a ticket that has none. For a `t/` upload it is what the
   * upload was sent with; at an `f/` key (`sha256` in the ticket) it is the last writer's, since files of one content share the object.
   */
  markReady(id: string, info: { size: number; etag: string | null; sha256?: string; key?: string; contentType?: string }, now: number): FileRow {
    const cur = this.get(id);
    if (!cur) throw err("FileNotFound", `File ${id} not found`);
    if (cur.state !== "pending") return cur;
    this.notBeingDeleted(info.key ?? cur.key);
    const updated = this.write(
      `UPDATE ${q(FILES_TABLE)} SET "state" = 'ready', "size" = ?, "etag" = ?, "sha256" = coalesce(?, "sha256"), "key" = coalesce(?, "key"), "content_type" = coalesce("content_type", ?), "updated_at" = ?, "zero_since" = CASE WHEN "refcount" = 0 AND "zero_since" > 0 THEN ? ELSE "zero_since" END WHERE "id" = ? AND "state" = 'pending' RETURNING *`,
      // The grace period of an unreferenced upload starts when it is confirmed, so the client has time to reference it.
      info.size, info.etag, info.sha256 ?? null, info.key ?? null, isType(info.contentType) ? info.contentType : null, now, since(now), id,
    )[0];
    // (One that was deleted meanwhile answers null as before.)
    if (updated && !this.isDeleted(cur)) this.options.onChange?.([id]);
    return updated ? toRow(updated) : this.get(id)!;
  }

  /** The upload was refused, for good: the row has no bytes, and never will. It goes now, or when no document names it. */
  markFailed(id: string, now: number): void {
    const cur = this.get(id);
    if (cur?.state !== "pending") return;
    this.write(`UPDATE ${q(FILES_TABLE)} SET "state" = 'failed', "zero_since" = CASE WHEN "refcount" = 0 THEN 0 END, "updated_at" = ? WHERE "id" = ? AND "state" = 'pending'`, now, id);
    if (!this.isDeleted(cur)) this.options.onChange?.([id]);
  }

  /**
   * The first ready file with this content (as the shard got them); for "shared", one that was deleted, and waits for its GC turn, only
   * if none of the first `COPIES_SEEN` is alive. There may be thousands of copies (one for each `store`, with "unique"), and this
   * runs inside a transaction with a limit of rows read: it reads one, as a rule, and never all.
   */
  private readyOf(sha256: string): FileRow | null {
    const some = `SELECT * FROM ${q(FILES_TABLE)} WHERE "sha256" = ? AND "state" = 'ready' ORDER BY "rowid" LIMIT`;
    const first = this.exec(`${some} 1`, sha256)[0];
    if (!first) return null;
    const alive = this.options.fileIds === "unique" || first.zero_since !== 0 ? first : this.exec(`SELECT * FROM (${some} ${COPIES_SEEN}) WHERE "zero_since" IS NOT 0 LIMIT 1`, sha256)[0];
    return toRow(alive ?? first);
  }

  /** Whether a GC turn, or an orphan sweep, is deleting the object behind `key`. By the few rows that are being deleted (`+`: not by the key, which thousands may share). */
  private isDeleting(key: string): boolean {
    return this.exec(`SELECT 1 AS x FROM ${q(FILES_TABLE)} WHERE +"key" = ? AND "state" = 'deleting' LIMIT 1`, key).length > 0;
  }

  /** Whether a file of this shard has the object at `key`, waits for it or lets it go. (`+`: by the key, whose first row says it as a rule.) */
  private isTaken(key: string): boolean {
    return this.exec(`SELECT 1 AS x FROM ${q(FILES_TABLE)} WHERE "key" = ? AND +"state" IN ('pending', 'ready', 'deleting') LIMIT 1`, key).length > 0;
  }

  /** The file for content that `same` has: `same` itself, or a new one (`fileIds: "unique"`, or `same` was deleted). */
  private again(same: FileRow, contentType: string | null, now: number, collect?: CollectFile): FileRow {
    if (this.options.fileIds === "unique" || same.zeroSince === 0) return this.insertReady({ ...same, contentType }, now, collect);
    // One id for whoever stores these bytes: stored by the app too, the file is the app's, and stays as its files do.
    if (collect === undefined) this.write(`DELETE FROM "_files_collect" WHERE "id" = ?`, same.id);
    // Stored for a document of the app, too: it is an ordinary file from the first one that names it.
    else if (collect === "abandoned") this.write(`UPDATE "_files_collect" SET "until_named" = 1 WHERE "id" = ? AND "until_named" = 0`, same.id);
    // Whoever gets the id now has the whole grace period to name it in a document. (Later than `created_at` in any case: `unregister`.)
    if (same.zeroSince !== null) this.write(`UPDATE ${q(FILES_TABLE)} SET "zero_since" = ?, "updated_at" = max(?, "created_at" + 1) WHERE "id" = ? AND "zero_since" IS NOT NULL`, since(now), now, same.id);
    return same;
  }

  /**
   * A ready row for content stored directly by the Worker (`ctx.storage.store` in actions). `objectType`: the type of the
   * object that was there, which is another file's word.
   */
  register(info: { sha256: string; size: number; contentType: string | null; etag: string | null; objectType?: string; collect?: CollectFile }, now: number): FileRow {
    const { objectType, collect, ...file } = info;
    checkCollect(collect, "ctx.storage.store");
    const key = fileKey(this.shardName(), file.sha256);
    const contentType = file.contentType ?? (objectType !== undefined && objectType !== UNTYPED ? UNTYPED : null);
    const same = this.readyOf(file.sha256);
    // (No GC turn took the object of a ready row: a `deleting` one beside it shares it, `gcBegin`.)
    if (same) return this.again(same, contentType, now, collect);
    this.notBeingDeleted(key);
    return this.insertReady({ ...file, contentType, key }, now, collect);
  }

  /**
   * The object of a file that `register` has just made could not be written, and nobody was told its id: it is deleted. Not so a file
   * that was there before, or that somebody else has got since (`again`).
   */
  unregister(id: string, now: number): void {
    this.takeBack(id, now);
  }

  /** Deletes a file that one `register` made and nobody else has got. Whether it was one. */
  private takeBack(id: string, now: number, and = ""): boolean {
    return this.write(`UPDATE ${q(FILES_TABLE)} SET "zero_since" = 0, "updated_at" = ? WHERE "id" = ? AND "state" = 'ready' AND "refcount" = 0 AND "zero_since" > 0 AND "updated_at" = "created_at"${and} RETURNING 1 AS x`, now, id).length > 0;
  }

  /** A new file whose object is there. */
  private insertReady(info: Pick<FileRow, "sha256" | "size" | "contentType" | "key" | "etag">, now: number, collect?: CollectFile): FileRow {
    const row: FileRow = {
      id: newStorageId(now),
      sha256: info.sha256,
      size: info.size,
      contentType: info.contentType,
      refcount: 0,
      state: "ready",
      key: info.key,
      etag: info.etag,
      token: randomToken(),
      multipart: false,
      createdAt: now,
      zeroSince: since(now),
    };
    this.write(
      `INSERT INTO ${q(FILES_TABLE)} ("id", "sha256", "size", "content_type", "refcount", "state", "key", "etag", "token", "multipart", "created_at", "updated_at", "zero_since") VALUES (?, ?, ?, ?, 0, 'ready', ?, ?, ?, 0, ?, ?, ?)`,
      row.id, row.sha256, row.size, row.contentType, row.key, row.etag, row.token, now, now, row.zeroSince,
    );
    this.mark(row.id, collect);
    return row;
  }

  /**
   * The orphan sweep (runtime admin `files/orphans`): which of `keys` are this shard's object keys (`emberObjectKey`)
   * with no `_files` row at all (whatever its state). With `claim`, each orphan gets a tombstone row (`deleting`, no reference) in the
   * same transaction: while it exists, `register`, `markReady` and direct uploads of that key are refused or go through
   * `t/` (as during a GC turn), so the caller can delete the object and then drop the tombstones (`gcFinish`). A
   * tombstone left behind (the caller died) becomes a stale `deleting` row once its claim ran out (ORPHAN_CLAIM_MS):
   * a GC turn then deletes the object and the row.
   */
  orphans(keys: readonly string[], claim: boolean, now: number): Array<{ key: string; id: string | null }> {
    const shard = this.shardName();
    const out: Array<{ key: string; id: string | null }> = [];
    const mine = [...new Set(keys)].filter((key) => typeof key === "string" && emberObjectKey(key)?.shard === shard);
    // A `t/<storageId>` upload whose row moved on to its `f/` key is still that row's: a confirmation that stopped
    // after marking it ready finishes from this object (the runtime's `confirmUpload`), so it is not an orphan while
    // the row exists. It becomes one when the file is deleted.
    const tmpIds = new Map<string, string>();
    for (const key of mine) {
      const parsed = parseFileKey(key);
      if (parsed?.kind === "t") tmpIds.set(key, parsed.rest);
    }
    // Which keys and t/ storage ids have a row: one statement for each list.
    const usedKeys = this.existing("key", mine);
    const usedIds = this.existing("id", [...tmpIds.values()]);
    for (const key of mine) {
      if (usedKeys.has(key)) continue;
      const tmp = tmpIds.get(key);
      if (tmp !== undefined && usedIds.has(tmp)) continue;
      let id: string | null = null;
      if (claim) {
        id = newStorageId(now);
        this.write(
          `INSERT INTO ${q(FILES_TABLE)} ("id", "sha256", "size", "content_type", "refcount", "state", "key", "token", "multipart", "created_at", "updated_at", "zero_since") VALUES (?, NULL, NULL, NULL, 0, 'deleting', ?, ?, 0, ?, ?, 0)`,
          // `updated_at` ahead of now: what keeps the GC from retrying this row as a stale one for ORPHAN_CLAIM_MS.
          id, key, randomToken(), now, now + ORPHAN_CLAIM_MS,
        );
      }
      out.push({ key, id });
    }
    return out;
  }

  /** Which of `values` some `_files` row has in `column` ("key" or "id", both indexed). */
  private existing(column: "key" | "id", values: readonly string[]): Set<string> {
    // (One row read for each: a key may have thousands.)
    const rows = this.exec(`SELECT "value" AS v FROM json_each(?) WHERE EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} AS f WHERE f.${q(column)} = "value")`, JSON.stringify(values));
    return new Set(rows.map((r) => String(r.v)));
  }

  /** When the next GC turn is due (ms), or null when nothing is collectable (or to be kept: `keepDue`). */
  nextGcAt(open = this.openImport()): number | null {
    // Ordered seeks instead of a CASE over every unreferenced row: a turn that failed to delete its objects (retried a
    // minute later; `_files_deleting`), the oldest unreferenced pending upload (held `pendingHoldMs`) and the oldest
    // other unreferenced row (held `graceMs`): the oldest of each state on `_files_gc_due`, a pending upload counting
    // there once explicitly deleted (`zero_since` = 0).
    const oldest = (state: FileState, extra = "") =>
      `(SELECT "zero_since" FROM ${q(FILES_TABLE)} WHERE ${UNREFERENCED} AND "state" = '${state}'${extra} ORDER BY "zero_since" LIMIT 1)`;
    // Held `graceMs`: every GC state (GC_STATE_LIST, tied to FileState), a pending one only once explicitly deleted.
    const graced = GC_STATE_LIST.map((state, i) => `${oldest(state, state === "pending" ? ` AND "zero_since" <= 0` : "")} AS g${i}`);
    // The WHERE: with nothing deleting or unreferenced (most shards, on every arm) two rows are read, not one per seek.
    const r = this.exec(
      `SELECT (SELECT "updated_at" FROM ${q(FILES_TABLE)} WHERE "state" = 'deleting' ORDER BY "updated_at" LIMIT 1) AS d, ` +
        `${oldest("pending", ` AND "zero_since" > 0`)} AS p, ${graced.join(", ")} ` +
        `WHERE EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} WHERE ${UNREFERENCED}) OR EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} WHERE "state" = 'deleting')`,
    )[0];
    const at: number[] = [];
    // (While an import is open: `gcBegin`. The turn at `settlesAt` ends one that stopped.)
    const settles = open && settlesAt(open);
    if (settles !== null) at.push(settles);
    const num = (v: unknown) => (v === null || v === undefined ? null : Number(v));
    const d = num(r?.d);
    const p = num(r?.p);
    // A stored file that "keep" is to keep has nothing that waits for it.
    const slack = this.options.unreferenced === "keep" ? Math.min(this.graceMs, KEEP_SLACK_MS) : 0;
    for (const [i, state] of GC_STATE_LIST.entries()) {
      const g = num(r?.[`g${i}`]);
      if (g !== null && (!open || g <= 0)) at.push(g + this.graceMs + (state === "ready" && g > 0 ? slack : 0));
    }
    if (d !== null) at.push(d + GC_RETRY_MS);
    if (p !== null && !open) at.push(p + this.pendingHoldMs);
    return at.length ? Math.min(...at) : null;
  }

  /**
   * `unreferenced: "keep"`: the stored files whose grace period is over wait for the collector no more, for good: also once the app
   * says "collect" again, as nobody was told that they would go. (`zero_since` is null, as for a file that an import brought
   * and that no document names.) One that was deleted (`zero_since` = 0) goes on waiting, and so does one stored with `collect`.
   * It looks at `KEEP_BATCH` at most, the oldest first. Returns how many stay.
   */
  keepDue(now: number): number {
    return this.write(
      `UPDATE ${q(FILES_TABLE)} SET "zero_since" = NULL, "updated_at" = ? WHERE ${KEEP_DUE} AND NOT ${MARKED} RETURNING 1 AS x`,
      now, now - this.graceMs,
    ).length;
  }

  /**
   * The files that a GC turn takes now, for who has to know before it (`gcBegin` at the same `now` takes these, and no other). `seen`: a query has an answer for it until then; not for a failed upload, nor for one that was
   * deleted with "allow". (One that `takeBack` or an app that said "refuse" deleted counts as seen: nothing says who heard of that.)
   *
   * While an import is open (import-window.ts), only files that were deleted (`zero_since` = 0): `delete` has asked the documents, and a batch that names
   * one since takes that back (`Importer.keepFiles`). For any other, a count of 0 says nothing before the import's end.
   */
  gcDue(now: number, limit = 100, open = this.openImport() !== null): Array<{ id: string; seen: boolean }> {
    const keep = !open && this.options.unreferenced === "keep";
    const due = (states: string) => `SELECT "id" FROM ${q(FILES_TABLE)} WHERE ${UNREFERENCED} AND "state" IN ${states} AND "zero_since" <= ? AND ${FileStore.DUE_AT} <= ?`;
    // (With "keep", of the ready ones those that were deleted and those stored with `collect`: `keepDue` may have left some of the others for the next turn.)
    const claim = open
      ? `${due(GC_STATES)} AND "zero_since" <= 0`
      : keep
      ? `SELECT "id" FROM (${due(`('pending', 'failed')`)} UNION ALL SELECT "id" FROM ${q(FILES_TABLE)} WHERE ${UNREFERENCED} AND "state" = 'ready' AND "zero_since" <= 0 ` +
        `UNION ALL SELECT "id" FROM ${q(FILES_TABLE)} WHERE ${KEEP_DUE} AND ${MARKED})`
      : due(GC_STATES);
    return this.exec(
      // Due rows: a `zero_since` range per state on `_files_gc_due`, bound by the shorter hold (every due row has
      // zero_since <= now - min(holds); the `pendingHoldMs` getter keeps it >= graceMs, so that is graceMs), then
      // DUE_AT, exact, for the pending uploads in that range still in their hold.
      `SELECT "id", ("state" != 'failed' AND NOT ${wasDeleted(`${q(FILES_TABLE)}."id"`)}) AS seen FROM ${q(FILES_TABLE)} WHERE "id" IN (${claim} LIMIT ?)`,
      now - Math.min(this.graceMs, this.pendingHoldMs), this.pendingHoldMs, this.graceMs, now, ...(keep ? [now - this.graceMs] : []), limit,
    ).map((r) => ({ id: r.id as string, seen: Number(r.seen) === 1 }));
  }

  /**
   * GC phase 1 (in a transaction): rows unreferenced for longer than the grace period become `deleting`. Returns
   * them with whether their object may be deleted (no live row shares the key; a failed upload is none: it holds no object). Rows left `deleting` by a crashed
   * turn are returned again.
   */
  gcBegin(now: number, limit = 100): Array<{ id: string; key: string; deleteObject: boolean }> {
    const open = this.openImport() !== null;
    // Stale `deleting` rows (a turn that crashed or failed) are retried; fresh ones are claimed.
    this.write(`UPDATE ${q(FILES_TABLE)} SET "updated_at" = ? WHERE "state" = 'deleting' AND "updated_at" <= ?`, now, now - GC_RETRY_MS);
    const due = this.gcDue(now, limit, open);
    if (due.length) {
      this.write(`UPDATE ${q(FILES_TABLE)} SET "state" = 'deleting', "updated_at" = ? WHERE "id" IN (SELECT "value" FROM json_each(?))`, now, JSON.stringify(due.map((f) => f.id)));
      const seen = due.filter((f) => f.seen).map((f) => f.id);
      if (seen.length) this.options.onChange?.(seen);
    }
    // Not before: it moves the window of `KEEP_DUE`, and what is taken has to be what `gcDue` said to who asked before the turn.
    if (!open && this.options.unreferenced === "keep") this.keepDue(now);
    const rows = this.exec(
      `SELECT f1."id" AS id, f1."key" AS key, NOT EXISTS (SELECT 1 FROM ${q(FILES_TABLE)} f2 WHERE f2."key" = f1."key" AND f2."state" NOT IN ('deleting', 'failed')) AS del ` +
        `FROM ${q(FILES_TABLE)} f1 WHERE f1."state" = 'deleting' AND f1."updated_at" = ? LIMIT ?`,
      now, limit,
    );
    return rows.map((r) => ({ id: r.id as string, key: r.key as string, deleteObject: Number(r.del) === 1 }));
  }

  /**
   * The sweep is done with tombstones it claimed (`orphans` with `claim`): drops the ones that are still its own.
   * A tombstone whose claim ran out (ORPHAN_CLAIM_MS) may already be a GC turn's, in the middle of its own delete:
   * dropping it then would let the key be registered again under that delete, so it stays for the GC to finish.
   * Returns how many were dropped.
   */
  releaseOrphans(ids: string[], now: number): number {
    let n = 0;
    for (const chunk of chunks(ids)) {
      n += this.write(`DELETE FROM ${q(FILES_TABLE)} WHERE "id" IN (${chunk.map(() => "?").join(", ")}) AND "state" = 'deleting' AND "updated_at" > ? RETURNING 1 AS x`, ...chunk, now).length;
    }
    return n;
  }

  /**
   * Rows stuck short of `ready` (the dashboard's storage cleanup, runtime admin `files/stuck`): `failed` uploads, and
   * `pending` ones that no client finished, older than `olderThan` (a creation time; a pending row also older than the
   * hold of its ticket, `pendingHoldMs`). Referenced ones are listed too (`refcount`): they are never collected. Paged
   * by id; `totals` (every stuck row of the shard, not just the page) on the first page only.
   */
  stuck(o: { olderThan: number; now: number; cursor?: string | null; limit?: number }): StuckPage {
    const limit = Math.max(1, Math.min(STUCK_PAGE_MAX, Math.floor(o.limit ?? 100)));
    const pendingBefore = Math.min(o.olderThan, o.now - this.pendingHoldMs);
    const where = `(("state" = 'failed' AND "created_at" <= ?) OR ("state" = 'pending' AND "created_at" <= ?))`;
    const page = this.exec(
      `SELECT * FROM ${q(FILES_TABLE)} WHERE ${where} AND "id" > ? ORDER BY "id" LIMIT ?`,
      o.olderThan, pendingBefore, o.cursor ?? "", limit + 1,
    ).map(toRow);
    const rows = page.slice(0, limit).map(stuckRow);
    const out: StuckPage = { rows, cursor: page.length > limit ? rows[rows.length - 1]!.id : null, done: page.length <= limit };
    if (!o.cursor) {
      const t = this.exec(`SELECT count(*) AS n, coalesce(sum("size"), 0) AS bytes, coalesce(sum("refcount" > 0), 0) AS referenced FROM ${q(FILES_TABLE)} WHERE ${where}`, o.olderThan, pendingBefore)[0];
      out.totals = { count: Number(t?.n ?? 0), bytes: Number(t?.bytes ?? 0), referenced: Number(t?.referenced ?? 0) };
    }
    return out;
  }

  /**
   * Queues stuck rows (see `stuck`) for the next GC turn (`zero_since = 0`: due now), re-checking each one in this
   * transaction: still `failed`/`pending`, older than the bound, and **no reference** (`refcount = 0`). The GC then
   * deletes the object only when no other live row shares its key. Returns what was queued and why the rest was not.
   */
  collectStuck(ids: readonly string[], o: { olderThan: number; now: number }): { queued: string[]; refused: Array<{ id: string; reason: "not_found" | "referenced" | "not_stuck" | "young" }> } {
    const pendingBefore = Math.min(o.olderThan, o.now - this.pendingHoldMs);
    const queued: string[] = [];
    const refused: Array<{ id: string; reason: "not_found" | "referenced" | "not_stuck" | "young" }> = [];
    const open = this.openImport();
    /** With "allow" they are gone at once; with "refuse" their GC turn says it. */
    const gone: string[] = [];
    for (const id of [...new Set(ids)]) {
      const r = typeof id === "string" ? this.get(id) : null;
      if (!r) refused.push({ id: String(id), reason: "not_found" });
      else if (r.state !== "failed" && r.state !== "pending") refused.push({ id, reason: "not_stuck" });
      else if (this.refsOf(r, open) !== 0) refused.push({ id, reason: "referenced" });
      else if (r.createdAt > (r.state === "pending" ? pendingBefore : o.olderThan)) refused.push({ id, reason: "young" });
      else {
        const done = this.write(
          `UPDATE ${q(FILES_TABLE)} SET "refcount" = 0, "zero_since" = 0, "updated_at" = ? WHERE "id" = ? AND "state" IN ('failed', 'pending') RETURNING 1 AS x`,
          o.now, id,
        );
        if (done.length) queued.push(id);
        else refused.push({ id, reason: "referenced" });
        if (done.length && r.state === "pending" && this.options.deleteInUse === "allow" && !this.isDeleted(r)) gone.push(id);
      }
    }
    if (gone.length) this.options.onChange?.(gone);
    return { queued, refused };
  }

  /** GC phase 2: the objects are gone (or shared); drop the rows. */
  gcFinish(ids: string[]): void {
    for (const chunk of chunks(ids)) {
      const gone = this.write(`DELETE FROM ${q(FILES_TABLE)} WHERE "id" IN (${chunk.map(() => "?").join(", ")}) AND "state" = 'deleting' RETURNING "id"`, ...chunk).map((r) => String(r.id));
      if (gone.length) this.write(`DELETE FROM "_files_collect" WHERE "id" IN (${gone.map(() => "?").join(", ")})`, ...gone);
    }
  }

  stats(): { total: number; ready: number; pending: number; deleting: number; unreferenced: number } {
    const r = this.exec(
      `SELECT count(*) AS total, sum("state" = 'ready') AS ready, sum("state" = 'pending') AS pending, sum("state" = 'deleting') AS deleting, sum("refcount" = 0) AS unreferenced FROM ${q(FILES_TABLE)} WHERE NOT (${IS_BLOB})`,
    )[0]!;
    return { total: Number(r.total ?? 0), ready: Number(r.ready ?? 0), pending: Number(r.pending ?? 0), deleting: Number(r.deleting ?? 0), unreferenced: Number(r.unreferenced ?? 0) };
  }
}

/** Rows per page of `FileStore.stuck`. */
export const STUCK_PAGE_MAX = 500;

/** A `_files` row stuck short of `ready` (no token: the upload capability never leaves the shard). */
export interface StuckFile {
  id: string;
  state: FileState;
  key: string;
  size: number | null;
  contentType: string | null;
  refcount: number;
  createdAt: number;
}

export interface StuckPage {
  rows: StuckFile[];
  cursor: string | null;
  done: boolean;
  /** Every stuck row of the shard (first page only). */
  totals?: { count: number; bytes: number; referenced: number };
}

const stuckRow = (r: FileRow): StuckFile => ({ id: r.id, state: r.state, key: r.key, size: r.size, contentType: r.contentType, refcount: r.refcount, createdAt: r.createdAt });

/** Distinct ids in groups of ID_CHUNK (bind parameters). */
function chunks(ids: readonly string[]): string[][] {
  const unique = [...new Set(ids.filter((id) => typeof id === "string"))];
  const out: string[][] = [];
  for (let i = 0; i < unique.length; i += ID_CHUNK) out.push(unique.slice(i, i + ID_CHUNK));
  return out;
}

function sameToken(a: string, b: string): boolean {
  if (typeof b !== "string" || a.length !== b.length) return false;
  let d = 0;
  for (let i = 0; i < a.length; i++) d |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return d === 0;
}

function checkCollect(x: CollectFile | undefined, where: string): boolean {
  if (x !== undefined && x !== "unused" && x !== "abandoned") throw err("ValidationError", `${where}: collect must be "unused" or "abandoned"`);
  return x !== undefined;
}

function checkUploadOptions(o: UploadOptions): UploadOptions {
  if (typeof o !== "object" || o === null) throw err("ValidationError", "generateUploadUrl: options must be an object");
  const out: UploadOptions = {};
  if (o.contentType !== undefined) {
    if (!isType(o.contentType)) throw err("ValidationError", "generateUploadUrl: bad contentType");
    out.contentType = o.contentType;
  }
  if (o.size !== undefined) {
    if (!Number.isSafeInteger(o.size) || o.size < 0) throw err("ValidationError", "generateUploadUrl: size must be a non-negative integer");
    out.size = o.size;
  }
  if (o.sha256 !== undefined) {
    if (typeof o.sha256 !== "string" || !SHA_RE.test(o.sha256.toLowerCase())) throw err("ValidationError", "generateUploadUrl: sha256 must be 64 hex chars");
    out.sha256 = o.sha256.toLowerCase();
  }
  if (o.multipart !== undefined) out.multipart = !!o.multipart;
  if (checkCollect(o.collect, "generateUploadUrl")) out.collect = o.collect!;
  return out;
}

/** Part numbers and sizes for a multipart upload of `size` bytes (R2: equal parts except the last). */
export function partPlan(size: number, partSize = DEFAULT_PART_SIZE): { partSize: number; parts: number } {
  let ps = Math.max(MIN_PART_SIZE, partSize);
  while (Math.ceil(size / ps) > MAX_PARTS) ps *= 2;
  return { partSize: ps, parts: Math.max(1, Math.ceil(size / ps)) };
}

