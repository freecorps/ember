// Files in the Worker (PLAN §7): R2 I/O around the shard's `_files` metadata.
//
//   PUT  /api/storage/put        proxy-mode single upload (token from the upload ticket)
//   PUT  /api/storage/part       proxy-mode multipart part
//   POST /api/storage/multipart  {op: create | parts | complete | abort}; S3 mode signs in the Worker (create may
//                                sign the first batch of part URLs too: `partNumbers` → `partUrls`)
//   POST /api/storage/confirm    explicit confirmation (dev, or a client that wants `ready` before continuing)
//   GET  /api/storage/get        proxy-mode download (HMAC-signed, expiring query)
//   GET  /api/storage/blob       a body of a `v.blob()` field, from R2 or from its shard (signed as `get`, in every mode)
//
// Confirmation also arrives from R2 event notifications (object-create → Queue → `queue()`): both paths run
// `confirmUpload`, which is idempotent.

import { redirected, type FileId } from "@freecorps/ember-values";
import { isLocalDev } from "./local-dev.ts";
import { readLimitedText } from "./body.ts";
import { MAX_FRAME_BYTES } from "./protocol.ts";
import { isUnmarkedFailure } from "./turn-guard.ts";
import {
  blobContent,
  blobIdOf,
  blobUrls,
  checkFilePart,
  EmberError,
  EMPTY_SHA256,
  OBJECT_BUSY,
  ORPHAN_CLAIM_MS,
  emberObjectKey,
  equalText,
  fileChanged,
  fileMetadata,
  fileKey,
  tmpKey,
  parseBlobKey,
  parseFileKey,
  partPlan,
  proxyGetSignature,
  signedCacheControl,
  serveBlob,
  isUploadToken,
  proxySigner,
  s3ObjectUrl,
  s3Signer,
  sha256HexOf,
  signRequest,
  toHex,
  STORED_FILE_POLICY,
  storedFileHeaders,
  type ActionBlobs,
  type ActionImages,
  type ActionStorage,
  type BlobUrls,
  type CollectFile,
  type DeleteFileOptions,
  type FileMetadata,
  type FileRow,
  type FileSigner,
  type GetUrlOptions,
  type ImageInput,
  type S3Config,
  type StorableData,
  type StoredBody,
  type StuckPage,
  type UploadOptions,
  type UploadTicket,
} from "@freecorps/ember-server";
import type { EmberEnv } from "./config.ts";

/** Signs proxy-mode download URLs under `ember dev` only. Published here: anywhere else, anybody could sign with it. */
export const DEV_STORAGE_SECRET = "ember-dev-storage-secret-do-not-use-in-production";

/** Minimal Images binding surface (`env.IMAGES`, https://developers.cloudflare.com/images/transform-images/bindings/). */
export interface ImagesBindingLike {
  input(stream: ReadableStream<Uint8Array>): {
    transform(t: Record<string, unknown>): any;
    output(o: { format: string; quality?: number }): Promise<{ response(): Response; contentType(): string; image(): ReadableStream<Uint8Array> }>;
  };
  info(stream: ReadableStream<Uint8Array>): Promise<{ width?: number; height?: number; format: string; fileSize?: number }>;
}

export interface FilesConfig {
  /** Unreferenced files are deleted after this (default: the variable `EMBER_FILES_GC_GRACE_MS`, else 24 h). */
  gcGraceMs?: number;
  /** Lifetime of upload and download URLs in seconds (default 3600). */
  urlTtlSeconds?: number;
  /**
   * A body of a `v.blob()` field goes this long after no document holds it any more (default: the variable `EMBER_BLOB_GRACE_MS`, else 31 days,
   * one more than a restore can reach back), and nothing goes for that long after a restore of the shard. With less, a restore can find a document without its body:
   * - one that was deleted, replaced or imported again since the time it goes back to;
   * - one that was written after that time, when the restore is undone later than this (and a day after the body was written).
   *
   * A longer one helps only 31 days after it was set: until then a restore can reach what the short one let go. An import has to end within this time, too.
   * A shorter one does not shorten point-in-time recovery: it keeps the bytes of a body up to 16 KB for 30 days after they went.
   */
  blobGraceMs?: number;
  /** Images binding override (default `env.EMBER_IMAGES`); tests pass a mock. */
  images?: ImagesBindingLike;
}

export type FileResult<T> = { ok: true; value: T } | { ok: false; code: string; message: string };

/** The Shard DO's file RPCs (runtime/src/shard.ts). */
export interface FileRpc {
  fileUploadTarget(shard: string, id: string, token: string | null): Promise<FileResult<FileRow>>;
  fileReady(shard: string, id: string, info: { size: number; etag: string | null; sha256?: string; key?: string; contentType?: string }): Promise<FileResult<FileRow>>;
  fileFail(shard: string, id: string): Promise<void>;
  /** The pending ones. */
  filesByKey(shard: string, key: string): Promise<FileRow[]>;
  /** `FileStore.live`. */
  fileMeta(shard: string, id: string): Promise<FileRow | null>;
  fileUrl(shard: string, id: string, opts: GetUrlOptions): Promise<string | null>;
  /** A body of a `v.blob()` field, with its bytes when the shard has them. Null: no such body. */
  blobRead(shard: string, id: string): Promise<StoredBody | null>;
  blobUrl(shard: string, ref: { id: string }, opts: GetUrlOptions): Promise<string | null>;
  fileRegister(shard: string, info: { sha256: string; size: number; contentType: string | null; etag: string | null; objectType?: string; collect?: CollectFile }): Promise<FileResult<string>>;
  /** The object of the file that `fileRegister` has just made could not be written (`FileStore.unregister`). */
  fileUnregister(shard: string, id: string): Promise<FileResult<null>>;
  fileGenerateUpload(shard: string, opts: UploadOptions): Promise<FileResult<UploadTicket>>;
  fileDelete(shard: string, id: string, opts?: DeleteFileOptions): Promise<FileResult<null>>;
  /** Which of `keys` no row references; `claim`: with a tombstone each (`FileStore.orphans`). */
  fileOrphans(shard: string, keys: string[], claim: boolean): Promise<FileResult<Array<{ key: string; id: string | null }>>>;
  /** Which of these keys of `v.blob()` bodies no row names; refused for a while after a restore (`restored`). */
  blobOrphans(shard: string, keys: string[]): Promise<FileResult<string[]>>;
  /** Drops the tombstones once their objects are deleted. */
  fileOrphansDone(shard: string, ids: string[]): Promise<FileResult<null>>;
  /** Rows stuck short of `ready` older than the grace period (`FileStore.stuck`). Admin API level 18. */
  fileStuck(shard: string, o: { graceMs: number; cursor?: string | null; limit?: number }): Promise<FileResult<StuckPage>>;
  /** Queues unreferenced stuck rows for the GC, re-checked in one transaction (`FileStore.collectStuck`). */
  fileStuckCollect(shard: string, ids: string[], o: { graceMs: number }): Promise<FileResult<StuckCollectResult>>;
}

/** What `fileStuckCollect` answers. */
export interface StuckCollectResult {
  queued: string[];
  refused: Array<{ id: string; reason: "not_found" | "referenced" | "not_stuck" | "young" }>;
}

const str = (x: unknown): string | undefined => (typeof x === "string" && x ? x : undefined);

export function r2BucketOf(env: EmberEnv): R2Bucket | null {
  return (env.EMBER_FILES as R2Bucket | undefined) ?? null;
}

/** S3 credentials for presigning (secrets EMBER_R2_ACCESS_KEY_ID / EMBER_R2_SECRET_ACCESS_KEY, vars EMBER_R2_ACCOUNT_ID / EMBER_R2_BUCKET). */
export function s3ConfigFromEnv(env: EmberEnv): S3Config | null {
  const accessKeyId = str(env.EMBER_R2_ACCESS_KEY_ID);
  const secretAccessKey = str(env.EMBER_R2_SECRET_ACCESS_KEY);
  const accountId = str(env.EMBER_R2_ACCOUNT_ID);
  const bucket = str(env.EMBER_R2_BUCKET);
  if (!accessKeyId || !secretAccessKey || !accountId || !bucket || env.EMBER_FILES_MODE === "proxy") return null;
  const endpoint = str(env.EMBER_R2_ENDPOINT);
  return { accountId, bucket, credentials: { accessKeyId, secretAccessKey }, ...(endpoint ? { endpoint } : {}) };
}

/**
 * Rotated secrets (`ember keys rotate`): `<NAME>` is generation 0 and `<NAME>_R<n>` generation n. The highest
 * generation signs; every one still bound verifies (the CLI keeps the current and the previous generation), so
 * values never have to be read back to rotate.
 */
export const rotatedSecrets = (env: Record<string, unknown>, name: string): string[] => secretGenerations(env, name).map(([, v]) => v);

/** `rotatedSecrets` with each one's generation. */
export function secretGenerations(env: Record<string, unknown>, name: string): Array<[number, string]> {
  const gens: Array<[number, string]> = [];
  const base = env[name];
  if (typeof base === "string" && base) gens.push([0, base]);
  const re = new RegExp(`^${name}_R(\\d+)$`);
  for (const [k, v] of Object.entries(env)) {
    const m = re.exec(k);
    if (m && typeof v === "string" && v) gens.push([Number(m[1]), v]);
  }
  return gens.sort((a, b) => b[0] - a[0]);
}

/** The secrets of proxy-mode download URLs, newest first. None without `EMBER_STORAGE_SECRET`, except under `ember dev`. */
function storageSecrets(env: EmberEnv): string[] {
  const secrets = rotatedSecrets(env, "EMBER_STORAGE_SECRET");
  return secrets.length || !isLocalDev(env) ? secrets : [DEV_STORAGE_SECRET];
}

/**
 * S3 presign when credentials are configured, else proxy mode through this Worker. Proxy URLs are relative to the
 * runtime (`/api/storage/...`, which the client joins with its `url`), or absolute under `EMBER_PUBLIC_URL` with the
 * mount `basePath` in them. Null without a bucket. Without a secret (`storageSecrets`) a download URL is refused; an
 * upload, which its own token authorizes, is not.
 */
export function fileSignerFromEnv(env: EmberEnv, basePath = ""): FileSigner | null {
  if (!r2BucketOf(env)) return null;
  const s3 = s3ConfigFromEnv(env);
  if (s3) return s3Signer(s3);
  const secret = storageSecrets(env)[0];
  const baseUrl = str(env.EMBER_PUBLIC_URL);
  // Relative URLs are relative to the runtime's own URL (the client joins them with its `url`, mount included);
  // absolute ones (EMBER_PUBLIC_URL, the origin) need the mount spelled out.
  const signer = proxySigner({ secret: secret ?? "", ...(baseUrl ? { baseUrl, ...(basePath ? { basePath: `${basePath}/api/storage` } : {}) } : {}) });
  if (secret) return signer;
  return {
    ...signer,
    getUrl() {
      throw new EmberError("StorageError", "EMBER_STORAGE_SECRET is not set, so file download URLs cannot be signed: set it as a secret of the Worker, to at least 32 random bytes (`ember deploy` does)");
    },
  };
}

/** What signs the tokens of uploads (`isUploadToken`). */
export const ticketSecretFromEnv = (env: EmberEnv): string | undefined => storageSecrets(env)[0];

/** The URLs of `v.blob()` bodies: always this Worker's, also where files have presigned ones. Null without a bucket. */
export function blobUrlsFromEnv(env: EmberEnv, basePath = ""): BlobUrls | null {
  if (!r2BucketOf(env)) return null;
  const secret = storageSecrets(env)[0];
  if (!secret) {
    return () => {
      throw new EmberError("StorageError", "EMBER_STORAGE_SECRET is not set, so the URLs of v.blob() bodies cannot be signed: set it as a secret of the Worker, to at least 32 random bytes (`ember deploy` does)");
    };
  }
  const baseUrl = str(env.EMBER_PUBLIC_URL)?.replace(/\/+$/, "");
  return blobUrls({ secret, base: `${baseUrl ? `${baseUrl}${basePath}` : ""}/api/storage` });
}

const CORS: Record<string, string> = {
  "access-control-allow-origin": "*",
  "access-control-allow-methods": "GET, HEAD, PUT, POST, OPTIONS",
  "access-control-allow-headers": "content-type, authorization, x-amz-checksum-sha256, range",
  "access-control-expose-headers": "etag, content-length, content-range",
  "access-control-max-age": "86400",
};

const json = (body: unknown, status = 200, extra: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...CORS, ...STORED_FILE_POLICY, ...extra } });
const fail = (status: number, code: string, message: string) => json({ ok: false, error: { code, message } }, status);

async function hashObject(bucket: R2Bucket, key: string): Promise<{ sha: string; size: number } | null> {
  const obj = await bucket.get(key);
  if (!obj) return null;
  const ds = new crypto.DigestStream("SHA-256");
  await obj.body.pipeTo(ds);
  return { sha: toHex(new Uint8Array(await ds.digest)), size: obj.size };
}

/**
 * On every object that this runtime writes to an `f/` key. One without it was sent by the client that has the ticket for the key: a
 * shard gives one at a time (`FileStore.generateUploadUrl`). No header of a presigned URL, which a bucket's CORS rules would have to name.
 */
const WRITTEN_BY_EMBER = { "ember-written": "1" };
/** How often `putContent` looks again when somebody else writes or deletes the object in between. */
const PUT_TRIES = 5;

/**
 * The object at the `f/` key of `sha`, written if it is not there (`seen`: what the caller's `head` found). **What this runtime writes never
 * replaces an object that has the content**: so once the client with the ticket for the key has sent it, its object stays without the mark for
 * as long as it exists, whoever stores the same content meanwhile, and its confirmation finds it (`sentFor`). The other way round, a PUT of
 * the client replaces the marked object. Null: `body` had nothing to write.
 */
export async function putContent(bucket: R2Bucket, key: string, sha: string, seen: R2Object | null, body: () => Promise<ReadableStream | Uint8Array | null>, httpMetadata: R2HTTPMetadata): Promise<{ object: R2Object; wrote: boolean } | null> {
  for (let i = 0; i < PUT_TRIES; i++) {
    if (seen && holds(seen, sha)) return { object: seen, wrote: false };
    const bytes = await body();
    if (!bytes) return null;
    const object = await bucket.put(key, bytes, { customMetadata: WRITTEN_BY_EMBER, httpMetadata, sha256: sha, onlyIf: seen ? { etagMatches: seen.etag } : { etagDoesNotMatch: "*" } });
    if (object) return { object, wrote: true };
    seen = await bucket.head(key);
  }
  throw new Error(`${key} is written and deleted by others all the time: try again`);
}
/** How far R2's clock may be behind the shard's. */
const CLOCK_SLACK_MS = 5 * 60_000;
/** Whether the object at the key of `row`'s content is what the client with its ticket sent, and not what was there or somebody else stored. */
const sentFor = (row: FileRow, head: R2Object): boolean => head.customMetadata?.["ember-written"] === undefined && head.uploaded.getTime() >= row.createdAt - CLOCK_SLACK_MS;

const checksumHex = (head: R2Object): string | null => {
  const c = head.checksums?.sha256;
  return c ? toHex(new Uint8Array(c)) : null;
};

export type ConfirmResult = { ok: true; file: FileMetadata } | { ok: false; status: number; code: string; message: string };

const metaOf = (r: FileRow): FileMetadata => fileMetadata(r);

/**
 * Checks the uploaded object and marks the file ready (idempotent). sha256-keyed objects are verified against the
 * R2 checksum (or re-hashed); `t/` uploads are hashed, copied to their content-addressed key and deleted.
 * `token: null` = trusted caller (queue consumer).
 */
export async function confirmUpload(bucket: R2Bucket, rpc: FileRpc, shard: string, id: string, token: string | null, known?: FileRow): Promise<ConfirmResult> {
  // `known`: the row the caller just read for (id, token) (multipart `complete`, the R2 event): no second RPC for it.
  const r = await confirmOnce(bucket, rpc, shard, id, token, known);
  if (r.ok || r.code !== "not_uploaded") return r;
  // A concurrent confirmer (the R2 event consumer vs. an explicit confirm/complete) may have moved the `t/` object
  // to its content-addressed key between our reads. If the row is ready now, that race was won by the other side.
  const again = await rpc.fileUploadTarget(shard, id, token);
  return again.ok && again.value.state === "ready" ? { ok: true, file: metaOf(again.value) } : r;
}

/** A ready file whose object is gone. (Not `not_uploaded`, which another confirmation may have made untrue meanwhile.) */
const OBJECT_LOST = "object_lost";

const notPending = (r: FileRow): ConfirmResult => ({ ok: false, status: 409, code: "upload_failed", message: `upload ${r.id} is ${r.state}` });

/** Whether the object at a content-addressed key is that content, as far as R2 knows (one written without a checksum is taken at its key's word). */
const holds = (head: R2Object, sha: string): boolean => (checksumHex(head) ?? sha) === sha;

/** `t/` uploads up to this size are read once into memory (hash and copy from the same bytes: one R2 read, not two). */
const SMALL_UPLOAD = 4 * 1024 * 1024;

async function confirmOnce(bucket: R2Bucket, rpc: FileRpc, shard: string, id: string, token: string | null, known?: FileRow): Promise<ConfirmResult> {
  let row: FileRow;
  if (known && known.id === id) row = known;
  else {
    const t = await rpc.fileUploadTarget(shard, id, token);
    if (!t.ok) return { ok: false, status: 404, code: t.code, message: t.message };
    row = t.value;
  }
  if (row.state === "ready") {
    // A confirmation that stopped after `fileReady` (the copy below failed, the Worker died) left its `t/` upload
    // behind, and maybe no object at the row's key: finish it from the upload before answering that it is ready.
    const tmp = tmpKey(shard, id);
    const left = row.key === tmp ? null : await bucket.head(tmp);
    if (left) {
      await ensureObject(bucket, row.key, parseFileKey(row.key)!.rest, async () => (await bucket.get(tmp))?.body ?? null, left.httpMetadata ?? {});
      await bucket.delete(tmp);
    } else if (!(await bucket.head(row.key))) {
      // (A restore to a time before the file was collected leaves such a row. An upload without the ticket's `sha256` brings the object back.)
      return { ok: false, status: 409, code: OBJECT_LOST, message: `the bytes of file ${id} are not stored any more: upload them again` };
    }
    return { ok: true, file: metaOf(row) };
  }
  if (row.state !== "pending") return notPending(row);
  const head = await bucket.head(row.key);
  const kind = parseFileKey(row.key)?.kind;
  if (!head || (kind === "f" && !sentFor(row, head))) return { ok: false, status: 409, code: "not_uploaded", message: "the object has not been uploaded yet" };
  const reject = async (code: string, message: string): Promise<ConfirmResult> => {
    // A `t/` object is this upload's alone. An `f/` one is of every file with that content: only the shard can tell that no
    // row names it, so its GC deletes it (`gcBegin`; `fileFail` makes this row due at once).
    if (kind !== "f") await bucket.delete(row.key);
    await rpc.fileFail(shard, id);
    return { ok: false, status: 400, code, message };
  };
  const badSize = (size: number) => (row.size !== null && size !== row.size ? reject("size_mismatch", `uploaded ${size} bytes, expected ${row.size}`) : null);
  const bad = badSize(head.size);
  if (bad) return bad;
  const contentType = head.httpMetadata?.contentType ? { contentType: head.httpMetadata.contentType } : {};
  if (kind === "f") {
    const own = checksumHex(head);
    const is = own ? { sha: own, size: head.size } : await hashObject(bucket, row.key);
    if (is?.sha !== row.sha256) return reject("checksum_mismatch", "the uploaded content does not match its sha256");
    const r = await rpc.fileReady(shard, id, { size: is.size, etag: head.etag, ...contentType });
    if (!r.ok) return { ok: false, status: 503, code: r.code, message: r.message };
    return r.value.state === "ready" ? { ok: true, file: metaOf(r.value) } : notPending(r.value);
  }
  // R2's own checksum when the upload carried one; else a small object is read once (hashed and copied from memory).
  let sha = checksumHex(head);
  let bytes: Uint8Array | null = null;
  if (!sha && head.size <= SMALL_UPLOAD) {
    const obj = await bucket.get(row.key);
    if (!obj) return { ok: false, status: 409, code: "not_uploaded", message: "the object has not been uploaded yet" };
    // Replaced since `head` by a larger upload: never buffered, hashed streaming below.
    if (obj.size > SMALL_UPLOAD) await obj.body.cancel();
    else {
      bytes = new Uint8Array(await obj.arrayBuffer());
      sha = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
    }
  }
  sha ??= (await hashObject(bucket, row.key))?.sha ?? null;
  if (!sha) return { ok: false, status: 409, code: "not_uploaded", message: "the object has not been uploaded yet" };
  if (row.sha256 && sha !== row.sha256) return reject("checksum_mismatch", "the uploaded content does not match its sha256");
  const final = fileKey(shard, sha);
  const sent = async () => bytes ?? (await bucket.get(row.key))?.body ?? null;
  const put = await putContent(bucket, final, sha, await bucket.head(final), sent, head.httpMetadata ?? {});
  if (!put) return { ok: false, status: 409, code: "not_uploaded", message: "the object disappeared" };
  const { object: target, wrote } = put;
  // The size of the bytes that have this hash. (Those that `head` saw may have been replaced before they were read: a URL can be used more than once.)
  const size = target.size;
  const wrong = badSize(size);
  if (wrong) {
    if (wrote) await dropUnreferenced(rpc, bucket, shard, final);
    return wrong;
  }
  const r = await rpc.fileReady(shard, id, { size, etag: target.etag, sha256: sha, key: final, ...contentType });
  if (!r.ok) return { ok: false, status: 503, code: r.code, message: r.message };
  if (r.value.state !== "ready") {
    // The upload ended meanwhile (an abort): its row does not name the copy made above.
    if (wrote) await dropUnreferenced(rpc, bucket, shard, final);
    return notPending(r.value);
  }
  // The `final` object seen above may have been an orphan that a GC turn or the orphan sweep deleted before the row
  // existed (`fileReady` is refused only while their tombstone is there). The row protects it from now on: copy again.
  // Also when this call wrote `final` itself: a deleter that decided before the put (see `store`) may have removed it.
  await ensureObject(bucket, final, sha, sent, head.httpMetadata ?? {});
  await bucket.delete(row.key);
  return { ok: true, file: metaOf(r.value) };
}

// ------------------------------------------------------------------------------------------------ S3 (multipart)

async function s3Fetch(c: S3Config, method: string, key: string, query: string, body?: string, headers: Record<string, string> = {}): Promise<{ status: number; text: string }> {
  const url = `${s3ObjectUrl(c, key)}${query}`;
  const signed = signRequest({ method, url, headers, credentials: c.credentials, date: Date.now(), payloadHash: body ? sha256HexOf(body) : EMPTY_SHA256 });
  const res = await fetch(url, { method, redirect: "manual", headers: signed, ...(body ? { body } : {}) });
  const why = redirected(res, url, true, "the bucket's");
  // (0 when it was followed all the same: the 200 of another address is no upload of ours.)
  if (why) return { status: res.redirected || res.status < 300 || res.status >= 400 ? 0 : res.status, text: why };
  return { status: res.status, text: await res.text() };
}

const xmlTag = (xml: string, tag: string) => new RegExp(`<${tag}>([^<]*)</${tag}>`).exec(xml)?.[1];
const xmlEscape = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

export const s3Multipart = {
  async create(c: S3Config, key: string, contentType: string | null): Promise<string> {
    const r = await s3Fetch(c, "POST", key, "?uploads", undefined, contentType ? { "content-type": contentType } : {});
    const id = xmlTag(r.text, "UploadId");
    if (r.status !== 200 || !id) throw new Error(`CreateMultipartUpload failed (${r.status}): ${xmlTag(r.text, "Message") ?? r.text.slice(0, 200)}`);
    return id;
  },
  async complete(c: S3Config, key: string, uploadId: string, parts: Array<{ partNumber: number; etag: string }>): Promise<string | null> {
    const body =
      "<CompleteMultipartUpload>" +
      parts.map((p) => `<Part><PartNumber>${p.partNumber}</PartNumber><ETag>${xmlEscape(p.etag)}</ETag></Part>`).join("") +
      "</CompleteMultipartUpload>";
    const r = await s3Fetch(c, "POST", key, `?uploadId=${encodeURIComponent(uploadId)}`, body, { "content-type": "application/xml" });
    // S3 may answer 200 with an <Error> body.
    if (r.status !== 200 || r.text.includes("<Error>")) throw new Error(`CompleteMultipartUpload failed (${r.status}): ${xmlTag(r.text, "Message") ?? r.text.slice(0, 200)}`);
    return xmlTag(r.text, "ETag")?.replace(/&quot;/g, '"') ?? null;
  },
  async abort(c: S3Config, key: string, uploadId: string): Promise<void> {
    await s3Fetch(c, "DELETE", key, `?uploadId=${encodeURIComponent(uploadId)}`);
  },
};

// ------------------------------------------------------------------------------------------------ HTTP

export interface StorageDeps {
  env: EmberEnv;
  /** The runtime's mount point (`EmberConfig.basePath`), for the URLs it signs. */
  basePath?: string;
  rpc: (shard: string) => FileRpc;
  checkShard: (shard: unknown) => string | null;
  /** The app says which shards a client may reach (`defineApp({ admitShard })`): an upload goes to one only with a ticket that it signed. */
  signedTickets: boolean;
}

const NOT_ITS_TICKET = "this is no upload ticket of that shard: with defineApp({ admitShard }) a ticket is signed (it needs EMBER_STORAGE_SECRET, which `ember deploy` sets), and one from before that is not taken";

/** Largest body of the storage JSON calls (`multipart`, `confirm`): the WebSocket frame limit (1 MiB), as the Worker's API calls. */
export const MAX_STORAGE_JSON_BYTES = MAX_FRAME_BYTES;

/** The JSON object of a storage call; null when malformed, "too_large" past `MAX_STORAGE_JSON_BYTES` (never buffered past it). */
async function readJson(request: Request): Promise<Record<string, unknown> | null | "too_large"> {
  try {
    const text = await readLimitedText(request, MAX_STORAGE_JSON_BYTES);
    if (text === null) return "too_large";
    const b: unknown = JSON.parse(text);
    return b && typeof b === "object" && !Array.isArray(b) ? (b as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

/** Part URLs signed per request (`op: parts`, or the first batch with `op: create`). */
const MAX_PART_URLS = 1000;
const PART_NUMBERS_LIMITS = `1..${MAX_PART_URLS} part numbers in 1..10000`;

/** The `partNumbers` of a multipart request: 1..MAX_PART_URLS integers in 1..10000, else null. */
function partNumbersOf(v: unknown): number[] | null {
  if (!Array.isArray(v) || !v.length || v.length > MAX_PART_URLS) return null;
  return v.every((n) => Number.isInteger(n) && n >= 1 && n <= 10_000) ? (v as number[]) : null;
}

function partUrls(signer: FileSigner, key: string, uploadId: string, nums: number[], o: { storageId: string; token: string; shard: string }) {
  const now = Date.now();
  return nums.map((n) => ({ partNumber: n, url: signer.partUrl(key, { uploadId, partNumber: n, ...o, now, expiresIn: 3600 }) }));
}

/** Handles `/api/storage/*`; null for other paths. */
export async function handleStorageRequest(request: Request, url: URL, deps: StorageDeps): Promise<Response | null> {
  if (!url.pathname.startsWith("/api/storage/")) return null;
  if (request.method === "OPTIONS") return new Response(null, { status: 204, headers: CORS });
  const bucket = r2BucketOf(deps.env);
  if (!bucket) return fail(501, "storage_disabled", "this deployment has no EMBER_FILES bucket");
  const route = url.pathname.slice("/api/storage/".length);

  if (route === "get") {
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method_not_allowed", "use GET");
    const signer = fileSignerFromEnv(deps.env, deps.basePath);
    if (signer?.mode !== "proxy") return fail(404, "not_found", "downloads use presigned R2 URLs in this deployment");
    const key = url.searchParams.get("k") ?? "";
    const exp = Number(url.searchParams.get("exp"));
    const ct = url.searchParams.get("ct") ?? "";
    const dl = url.searchParams.get("dl") ?? "";
    // Key rotation (`ember keys rotate --files`): URLs signed with the previous generation stay valid until they expire.
    const secrets = storageSecrets(deps.env);
    const sig = url.searchParams.get("sig") ?? "";
    if (!key || !Number.isFinite(exp) || !secrets.some((s) => equalText(sig, proxyGetSignature(s, key, exp, ct, dl)))) return fail(403, "bad_signature", "invalid signature");
    if (exp * 1000 < Date.now()) return fail(403, "expired", "the URL has expired");
    const obj = await bucket.get(key, { range: request.headers, onlyIf: request.headers });
    if (!obj) return fail(404, "not_found", "no such file");
    // Of what is stored with the object only its type (which decides how it is served) and how its bytes are encoded: the
    // upload may have set the others, a `content-disposition: inline` among them.
    const meta = obj.httpMetadata;
    const headers = new Headers({ ...CORS, ...storedFileHeaders(ct || meta?.contentType, dl) });
    if (meta?.contentEncoding) headers.set("content-encoding", meta.contentEncoding);
    if (meta?.contentLanguage) headers.set("content-language", meta.contentLanguage);
    headers.set("etag", obj.httpEtag);
    headers.set("cache-control", signedCacheControl(exp, Date.now()));
    if (!("body" in obj)) return new Response(null, { status: 304, headers });
    const range = (obj as R2ObjectBody & { range?: { offset?: number; length?: number } }).range;
    if (range && request.headers.has("range") && range.offset !== undefined) {
      const len = range.length ?? obj.size - range.offset;
      headers.set("content-range", `bytes ${range.offset}-${range.offset + len - 1}/${obj.size}`);
      return new Response(request.method === "HEAD" ? null : obj.body, { status: 206, headers });
    }
    return new Response(request.method === "HEAD" ? null : obj.body, { headers });
  }

  if (route === "blob") {
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method_not_allowed", "use GET");
    const r = await serveBlob(request, url.searchParams, {
      secrets: storageSecrets(deps.env),
      equal: equalText,
      now: Date.now(),
      read: async (t) => {
        const shard = deps.checkShard(t.shard);
        return shard ? readBody(bucket, deps.rpc(shard), shard, t.id, t.small ? null : t.key) : null;
      },
    });
    if (!(r instanceof Response)) return fail(...r);
    for (const [k, v] of Object.entries(CORS)) r.headers.set(k, v);
    return r;
  }

  if (route === "put" || route === "part") {
    if (request.method !== "PUT") return fail(405, "method_not_allowed", "use PUT");
    const shard = deps.checkShard(url.searchParams.get("shard"));
    const id = url.searchParams.get("id") ?? "";
    const token = url.searchParams.get("token") ?? "";
    if (!shard || !id || !token) return fail(400, "bad_request", "expected ?shard, id and token");
    if (deps.signedTickets && !isUploadToken(storageSecrets(deps.env), shard, id, token)) return fail(403, "shard_refused", NOT_ITS_TICKET);
    const t = await deps.rpc(shard).fileUploadTarget(shard, id, token);
    if (!t.ok) return fail(404, t.code, t.message);
    const row = t.value;
    if (row.state !== "pending") return fail(409, "not_pending", `upload ${id} is ${row.state}`);
    if (!request.body) return fail(400, "bad_request", "empty body");
    if (route === "put") {
      if (row.multipart) return fail(400, "bad_request", "this upload is multipart");
      const len = request.headers.get("content-length");
      if (row.size !== null && len !== null && Number(len) !== row.size) return fail(400, "size_mismatch", `content-length ${len}, expected ${row.size}`);
      try {
        const obj = await bucket.put(row.key, request.body, {
          httpMetadata: { contentType: row.contentType ?? request.headers.get("content-type") ?? "application/octet-stream" },
          ...(row.sha256 ? { sha256: row.sha256 } : {}),
        });
        return json({ ok: true, etag: obj?.etag ?? null }, 200, obj ? { etag: obj.httpEtag } : {});
      } catch (e) {
        return fail(400, "upload_rejected", (e as Error).message);
      }
    }
    const uploadId = url.searchParams.get("uploadId") ?? "";
    const part = Number(url.searchParams.get("part"));
    if (!row.multipart || !uploadId || !Number.isInteger(part) || part < 1 || part > 10_000) return fail(400, "bad_request", "expected a multipart upload, uploadId and part 1..10000");
    try {
      const up = bucket.resumeMultipartUpload(row.key, uploadId);
      const r = await up.uploadPart(part, request.body);
      return json({ ok: true, partNumber: r.partNumber, etag: r.etag }, 200, { etag: r.etag });
    } catch (e) {
      return fail(400, "upload_rejected", (e as Error).message);
    }
  }

  if (route === "multipart" || route === "confirm") {
    if (request.method !== "POST") return fail(405, "method_not_allowed", "use POST");
    const body = await readJson(request);
    if (body === "too_large") return fail(413, "too_large", `the request body is at most ${MAX_STORAGE_JSON_BYTES} bytes`);
    if (!body) return fail(400, "bad_request", "body must be a JSON object");
    const shard = deps.checkShard(body.shard);
    const id = typeof body.storageId === "string" ? body.storageId : "";
    const token = typeof body.token === "string" ? body.token : "";
    if (!shard || !id || !token) return fail(400, "bad_request", "expected {shard, storageId, token}");
    if (deps.signedTickets && !isUploadToken(storageSecrets(deps.env), shard, id, token)) return fail(403, "shard_refused", NOT_ITS_TICKET);
    const rpc = deps.rpc(shard);
    if (route === "confirm") {
      const r = await confirmUpload(bucket, rpc, shard, id, token);
      return r.ok ? json({ ok: true, file: r.file }) : fail(r.status, r.code, r.message);
    }
    const t = await rpc.fileUploadTarget(shard, id, token);
    if (!t.ok) return fail(404, t.code, t.message);
    const row = t.value;
    if (!row.multipart) return fail(400, "bad_request", "this upload is not multipart");
    if (row.state !== "pending") return fail(409, "not_pending", `upload ${id} is ${row.state}`);
    const s3 = s3ConfigFromEnv(deps.env);
    const signer = fileSignerFromEnv(deps.env, deps.basePath)!;
    const uploadId = typeof body.uploadId === "string" ? body.uploadId : "";
    try {
      switch (body.op) {
        case "create": {
          // `partNumbers` (optional): the first batch of part URLs, answered as `partUrls` so the client skips that
          // `parts` call. Checked before the upload is created, with the limits of `parts`; a client that does not
          // ask (no field, or an empty list) gets the old answer.
          const none = body.partNumbers == null || (Array.isArray(body.partNumbers) && !body.partNumbers.length);
          const asked = none ? [] : partNumbersOf(body.partNumbers);
          if (!asked) return fail(400, "bad_request", `expected partNumbers: ${PART_NUMBERS_LIMITS}`);
          const up = s3
            ? await s3Multipart.create(s3, row.key, row.contentType)
            : (await bucket.createMultipartUpload(row.key, { httpMetadata: { contentType: row.contentType ?? "application/octet-stream" } })).uploadId;
          const plan = row.size !== null ? partPlan(row.size) : null;
          // Part numbers past the plan (the client guessed with the ticket's part size) are not signed: no part uses them.
          const sign = plan ? asked.filter((n) => n <= plan.parts) : asked;
          return json({ ok: true, uploadId: up, ...(plan ? plan : {}), ...(sign.length ? { partUrls: partUrls(signer, row.key, up, sign, { storageId: id, token, shard }) } : {}) });
        }
        case "parts": {
          const nums = partNumbersOf(body.partNumbers);
          if (!uploadId || !nums) return fail(400, "bad_request", `expected uploadId and ${PART_NUMBERS_LIMITS}`);
          return json({ ok: true, parts: partUrls(signer, row.key, uploadId, nums, { storageId: id, token, shard }) });
        }
        case "complete": {
          const parts = Array.isArray(body.parts) ? (body.parts as Array<{ partNumber: number; etag: string }>) : [];
          if (!uploadId || !parts.length || parts.some((p) => !Number.isInteger(p?.partNumber) || typeof p?.etag !== "string")) return fail(400, "bad_request", "expected uploadId and parts [{partNumber, etag}]");
          const sorted = [...parts].sort((a, b) => a.partNumber - b.partNumber);
          if (s3) await s3Multipart.complete(s3, row.key, uploadId, sorted);
          else await bucket.resumeMultipartUpload(row.key, uploadId).complete(sorted.map((p) => ({ partNumber: p.partNumber, etag: p.etag })));
          const r = await confirmUpload(bucket, rpc, shard, id, token, row);
          return r.ok ? json({ ok: true, file: r.file }) : fail(r.status, r.code, r.message);
        }
        case "abort": {
          if (!uploadId) return fail(400, "bad_request", "expected uploadId");
          if (s3) await s3Multipart.abort(s3, row.key, uploadId);
          else await bucket.resumeMultipartUpload(row.key, uploadId).abort();
          await rpc.fileFail(shard, id);
          return json({ ok: true });
        }
        default:
          return fail(400, "bad_request", "op must be create | parts | complete | abort");
      }
    } catch (e) {
      if (isUnmarkedFailure(e)) throw e; // the shard's, not R2's: the Worker's `failed` answers it (503, retry)
      return fail(502, "multipart_failed", (e as Error).message);
    }
  }
  return fail(404, "not_found", "not found");
}

// ------------------------------------------------------------------------------------------------ R2 events

/** R2 event notification message (https://developers.cloudflare.com/r2/buckets/event-notifications/). */
export interface R2EventMessage {
  account: string;
  bucket: string;
  action: string;
  object: { key: string; size?: number; eTag?: string };
  eventTime?: string;
  copySource?: { bucket: string; object: string };
}

export function isR2Event(body: unknown): body is R2EventMessage {
  const b = body as R2EventMessage | null;
  return !!b && typeof b === "object" && typeof b.action === "string" && typeof b.bucket === "string" && typeof b.object?.key === "string";
}

/**
 * Object-create events confirm the pending uploads that target the key (a `t/` key names its upload; an `f/` key
 * may serve several). Delete events and foreign keys are ignored. Throws on transient failures (→ retry).
 */
export async function handleR2Event(msg: R2EventMessage, deps: StorageDeps): Promise<{ confirmed: string[] }> {
  const confirmed: string[] = [];
  if (/delete/i.test(msg.action) || /lifecycle/i.test(msg.action)) return { confirmed };
  const bucket = r2BucketOf(deps.env);
  const parsed = parseFileKey(msg.object.key);
  if (!bucket || !parsed) return { confirmed };
  const shard = deps.checkShard(parsed.shard);
  if (!shard) return { confirmed };
  const rpc = deps.rpc(shard);
  const rows = await rpc.filesByKey(shard, msg.object.key);
  for (const row of rows) {
    const r = await confirmUpload(bucket, rpc, shard, row.id, null, row);
    if (r.ok) confirmed.push(row.id);
    else if (r.status >= 500) throw new Error(`${r.code}: ${r.message}`);
  }
  return { confirmed };
}

// ------------------------------------------------------------------------------------------------ actions

/**
 * The bytes of a body, from R2 or from its shard; null when neither has it. `first`: its key, to look in R2 before asking the
 * shard. What the shard says is asked again of R2: the copy may have finished in between.
 */
export async function readBody(bucket: R2Bucket, rpc: Pick<FileRpc, "blobRead">, shard: string, id: string, first: string | null): Promise<Uint8Array | null> {
  const inR2 = async (key: string) => {
    const o = await bucket.get(key);
    return o && new Uint8Array(await o.arrayBuffer());
  };
  const there = first === null ? null : await inR2(first);
  if (there) return there;
  const row = await rpc.blobRead(shard, id);
  return row && (row.bytes ?? inR2(row.key));
}

/** `ctx.blobs` of an action on `shard`. */
export function actionBlobs(env: EmberEnv, shard: string, rpc: () => FileRpc): ActionBlobs {
  return {
    async get(ref) {
      const row = await rpc().blobRead(shard, blobIdOf(ref, "ctx.blobs.get"));
      if (!row) return null;
      let { bytes } = row;
      if (!bytes) {
        const o = await r2BucketOf(env)?.get(row.key);
        if (!o) return null;
        bytes = new Uint8Array(await o.arrayBuffer());
      }
      return blobContent(row.text, bytes);
    },
    url: async (ref, opts) => rpc().blobUrl(shard, { id: blobIdOf(ref, "ctx.blobs.url") }, opts ?? {}),
  };
}

async function toBytes(data: StorableData): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  if (data instanceof Uint8Array) return data;
  if (data instanceof ArrayBuffer) return new Uint8Array(data);
  return new Uint8Array(await (data as Blob).arrayBuffer());
}

/** Writes `key` again when it is missing (after the row that references it exists). */
async function ensureObject(bucket: R2Bucket, key: string, sha: string, body: () => Promise<ReadableStream | Uint8Array | null>, httpMetadata: R2HTTPMetadata): Promise<void> {
  if (!(await putContent(bucket, key, sha, await bucket.head(key), body, httpMetadata))) throw new Error(`the upload disappeared before ${key} could be written again`);
}

/**
 * Deletes the objects among `keys` (all of `shard`) that no `_files` row references, safely against a concurrent
 * upload of the same content: the shard tombstones the orphans in the transaction that checks them (registering or
 * confirming that key is refused meanwhile), the objects go, then the tombstones. Returns the keys deleted. A failure
 * after the claim leaves tombstones that the shard's GC finishes (a stale `deleting` row).
 */
export async function deleteOrphans(bucket: R2Bucket, rpc: Pick<FileRpc, "fileOrphans" | "fileOrphansDone">, shard: string, keys: string[], now: () => number = Date.now): Promise<string[]> {
  const asked = now();
  const claimed = await rpc.fileOrphans(shard, keys, true);
  if (!claimed.ok) throw Object.assign(new Error(claimed.message), { code: claimed.code });
  const mine = claimed.value.filter((o): o is { key: string; id: string } => o.id !== null);
  if (!mine.length) return [];
  // The claim is this sweep's for ORPHAN_CLAIM_MS, counted by the shard from when it wrote the tombstones (after
  // `asked`). A sweep that got its answer late does not delete on what may be left of it: past that, a GC turn may
  // finish the tombstone and a new upload may register the key. The tombstones stay, and the shard's GC deletes the
  // objects itself (it removes a row only after its own delete) when the release below cannot drop them.
  if (now() - asked > ORPHAN_CLAIM_MS / 2) {
    // Best effort: the shard drops the tombstones that are still this sweep's (by its own clock), so the content is
    // not held for the rest of the claim and a later sweep can take the objects; the ones it keeps go to its GC.
    await rpc.fileOrphansDone(shard, mine.map((o) => o.id)).catch(() => undefined);
    throw Object.assign(new Error(`the claim on ${mine.length} object(s) of ${shard} took too long to come back; nothing was deleted (run the sweep again)`), { code: "OrphanClaimLate" });
  }
  await bucket.delete(mine.map((o) => o.key));
  // The objects are gone whatever happens next: a release that fails (an answer or a thrown RPC) leaves tombstones
  // for the GC, and the keys are still reported as deleted.
  const left = await rpc.fileOrphansDone(shard, mine.map((o) => o.id)).then(
    (done) => (done.ok ? null : `${done.code}: ${done.message}`),
    (e: unknown) => (e as Error).message,
  );
  if (left !== null) console.error(`ember: files: ${mine.length} orphan tombstone(s) of ${shard} left for the GC: ${left}`);
  return mine.map((o) => o.key);
}

/** Whose object `key` is: a file's (`f/`, `t/`) or a `v.blob()` body's (`b/`). Null: neither, so nobody touches it. */
function ownerOf(key: string): { shard: string; blob: boolean } | null {
  const file = emberObjectKey(key);
  if (file) return { shard: file.shard, blob: false };
  const blob = parseBlobKey(key);
  return blob && { shard: blob.shard, blob: true };
}

/** Under this age an object is no orphan. A body's never under a day, whatever is asked: a copy or an import may be about to write its row. */
const youngest = (blob: boolean, graceMs: number): number => (blob ? Math.max(graceMs, ORPHAN_GRACE_MS) : graceMs);

/**
 * The orphans among `keys`, all of `shard` and of one kind; with `del` they are deleted. A body's need no tombstone: its key is never used
 * twice, so no row can name the object between the shard's answer and the delete, nor after a restore in between (blob-fields.md §7).
 */
async function orphansOf(bucket: R2Bucket, rpc: FileRpc, shard: string, blob: boolean, keys: string[], del: boolean): Promise<string[]> {
  if (!blob) return del ? deleteOrphans(bucket, rpc, shard, keys) : unwrap(await rpc.fileOrphans(shard, keys, false)).map((x) => x.key);
  const gone = unwrap(await rpc.blobOrphans(shard, keys));
  if (del && gone.length) await bucket.delete(gone);
  return gone;
}

/** The objects of a page by shard and kind. */
function grouped<T extends { key: string }>() {
  const groups = new Map<string, { shard: string; blob: boolean; objs: T[] }>();
  return {
    groups,
    add(owner: { shard: string; blob: boolean }, obj: T): void {
      const k = `${owner.blob ? "b" : "f"}/${owner.shard}`;
      let g = groups.get(k);
      if (!g) groups.set(k, (g = { ...owner, objs: [] }));
      g.objs.push(obj);
    },
  };
}

function unwrap<T>(r: FileResult<T>): T {
  if (r.ok) return r.value;
  throw Object.assign(new Error(r.message), { code: r.code });
}

/** How long `store` waits between its tries while the object of the same bytes is being deleted: 3.1 s in all. A turn that failed is retried after 60 s, which it does not wait for. */
const BUSY_WAITS_MS = [100, 200, 400, 800, 1600];

/** Best effort: the cleanup of a failed `store` must not hide its error. */
async function dropUnreferenced(rpc: FileRpc, bucket: R2Bucket, shard: string, key: string): Promise<void> {
  try {
    await deleteOrphans(bucket, rpc, shard, [key]);
  } catch (e) {
    console.error(`ember: files: could not remove ${key} after a failed store (the orphan sweep can): ${(e as Error).message}`);
  }
}

export function actionStorage(env: EmberEnv, shard: string, rpc: () => FileRpc): ActionStorage {
  const bucket = () => {
    const b = r2BucketOf(env);
    if (!b) throw Object.assign(new Error("storage is not configured (no EMBER_FILES bucket binding)"), { code: "StorageError" });
    return b;
  };
  return {
    getUrl: (id, opts) => rpc().fileUrl(shard, id, opts ?? {}),
    getMetadata: async (id) => {
      const r = await rpc().fileMeta(shard, id);
      return r && (r.state === "ready" || r.state === "pending") ? metaOf(r) : null;
    },
    async get(id) {
      const r = await rpc().fileMeta(shard, id);
      if (!r || r.state !== "ready") return null;
      const obj = await bucket().get(r.key);
      if (!obj) return null;
      return { storageId: id, size: obj.size, sha256: r.sha256, contentType: r.contentType ?? obj.httpMetadata?.contentType ?? null, body: obj.body, arrayBuffer: () => obj.arrayBuffer(), text: () => obj.text(), blob: async () => new Blob([await obj.arrayBuffer()], { type: r.contentType ?? "" }) };
    },
    async open(id) {
      const r = await rpc().fileMeta(shard, id);
      if (!r || r.state !== "ready") return null;
      const head = await bucket().head(r.key);
      if (!head) return null;
      return {
        storageId: id,
        size: head.size,
        sha256: r.sha256,
        contentType: r.contentType ?? head.httpMetadata?.contentType ?? null,
        async read(offset, length) {
          if (!checkFilePart(id, head.size, offset, length)) return new Uint8Array(0);
          const o = await bucket().get(r.key, { range: { offset, length }, onlyIf: { etagMatches: head.etag } });
          // Null: deleted. Without a body: another object under the key.
          if (!o || !("body" in o)) throw fileChanged(id);
          return new Uint8Array(await o.arrayBuffer());
        },
      };
    },
    async store(data, opts) {
      const bytes = await toBytes(data);
      const sha = toHex(new Uint8Array(await crypto.subtle.digest("SHA-256", bytes)));
      const key = fileKey(shard, sha);
      const contentType = opts?.contentType ?? (data instanceof Blob && data.type ? data.type : null);
      const b = bucket();
      const body = async () => bytes;
      const http = { contentType: contentType ?? "application/octet-stream" };
      const { object: head, wrote } = (await putContent(b, key, sha, await b.head(key), body, http))!;
      const there = wrote ? undefined : head.httpMetadata?.contentType;
      let r: FileResult<string>;
      try {
        const info = { sha256: sha, size: bytes.byteLength, contentType, etag: head.etag, ...(there !== undefined ? { objectType: there } : {}), ...(opts?.collect !== undefined ? { collect: opts.collect } : {}) };
        r = await rpc().fileRegister(shard, info);
        // The shard is deleting an earlier file of these bytes: soon over, and the object is written again below.
        for (const ms of BUSY_WAITS_MS) {
          if (r.ok || r.message !== OBJECT_BUSY) break;
          await new Promise((done) => setTimeout(done, ms));
          r = await rpc().fileRegister(shard, info);
        }
      } catch (e) {
        if (wrote) await dropUnreferenced(rpc(), b, shard, key);
        throw e;
      }
      // Not registered (a refused shard, a limit, ...): the object this call wrote goes, unless a row references it
      // (a concurrent store of the same content). Left in place when the shard cannot say: the orphan sweep finds it.
      if (!r.ok && wrote) await dropUnreferenced(rpc(), b, shard, key);
      const id = unwrap(r) as FileId;
      // The object seen by `head` may have been an orphan that a GC turn or the orphan sweep deleted before the row
      // existed (`fileRegister` is refused only while their tombstone is there). The row protects it from now on.
      // Also after writing it here: until the row exists nothing protects a fresh object either, and a deleter that
      // decided before this put (a GC retry of a stale tombstone, a sweep working from an older listing) may remove
      // it and drop its tombstone before `fileRegister` runs.
      try {
        await ensureObject(b, key, sha, body, http);
      } catch (e) {
        // Else the shard would say that it has bytes that are nowhere, for good in an app that keeps its files.
        await rpc()
          .fileUnregister(shard, id)
          .then(unwrap)
          .catch((why: unknown) => console.error(`ember: files: ${id} has no object, and could not be deleted after a failed store: ${(why as Error).message}`));
        throw e;
      }
      return id;
    },
    generateUploadUrl: async (opts) => unwrap(await rpc().fileGenerateUpload(shard, opts ?? {})),
    delete: async (id, opts) => {
      unwrap(await rpc().fileDelete(shard, id, opts));
    },
  };
}

export function actionImages(binding: ImagesBindingLike | undefined, storage: ActionStorage): ActionImages {
  const images = () => {
    if (!binding) throw Object.assign(new Error("no Images binding (EMBER_IMAGES)"), { code: "StorageError" });
    return binding;
  };
  const stream = async (input: ImageInput): Promise<ReadableStream<Uint8Array>> => {
    if (typeof input === "string") {
      const f = await storage.get(input);
      if (!f) throw Object.assign(new Error(`File ${input} not found or not ready`), { code: "FileNotFound" });
      return f.body;
    }
    if (input instanceof ReadableStream) return input;
    const bytes = input instanceof Uint8Array ? input : input instanceof ArrayBuffer ? new Uint8Array(input) : new Uint8Array(await (input as Blob).arrayBuffer());
    return new Blob([bytes]).stream();
  };
  const api: ActionImages = {
    async transform(input, transform, output = { format: "image/webp" }) {
      const res = await images().input(await stream(input)).transform(transform).output(output);
      const r = res.response();
      return { bytes: new Uint8Array(await r.arrayBuffer()), contentType: res.contentType() };
    },
    async info(input) {
      return images().info(await stream(input));
    },
    async thumbnail(storageId, opts = {}) {
      const t: Record<string, unknown> = { width: opts.width ?? 256 };
      if (opts.height !== undefined) t.height = opts.height;
      if (opts.fit) t.fit = opts.fit;
      const out = await api.transform(storageId, t, { format: opts.format ?? "image/webp", ...(opts.quality !== undefined ? { quality: opts.quality } : {}) });
      return storage.store(out.bytes, { contentType: out.contentType });
    },
  };
  return api;
}

// ------------------------------------------------------------------------------------------------ orphan sweep

/** Default age below which an object is never an orphan (an upload in flight, an import between blob and row). */
export const ORPHAN_GRACE_MS = 24 * 3_600_000;
/** An import takes no object older than this for a body: long before the sweep could, or anybody else. */
export const IMPORT_OBJECT_MS = ORPHAN_GRACE_MS / 2;
/** Objects listed per page (R2 lists at most 1000). */
export const ORPHAN_PAGE_DEFAULT = 500;
export const ORPHAN_PAGE_MAX = 1000;

export interface OrphanSweepOptions {
  /** Where the previous page stopped (`cursor` of its result); absent: from the start of the bucket. */
  cursor?: string | null;
  limit?: number;
  graceMs?: number;
  /** Delete the orphans of this page (default: only list them). */
  delete?: boolean;
  now?: number;
}

export interface OrphanSweepPage {
  /** Objects listed in this page. */
  scanned: number;
  /** Not the key of a file (`f/<shard>/<sha256>`, `t/<shard>/<storageId>`) or of a body (`b/<shard>/<id>`): never touched. */
  foreign: number;
  /** Ember keys newer than the grace period: not considered. */
  young: number;
  /** Objects no row of their shard references (deleted ones included, when `delete`). */
  orphans: Array<{ key: string; shard: string; size: number; uploaded: number }>;
  deleted: number;
  /** Shards that could not answer (refused, unreachable): their objects were left alone. */
  skipped: Array<{ shard: string; keys: number; code: string; message: string }>;
  graceMs: number;
  cursor: string | null;
  done: boolean;
}

/**
 * One page of the orphan sweep (admin `POST /api/_ember/files/orphans`, `ember files orphans`). Lists `limit` objects
 * of the bucket (never the whole bucket), keeps the Ember keys older than the grace period, and asks each key's shard
 * (the key names it: an object belongs to exactly one shard) which of them no `_files` row references. With `delete`
 * they are removed, a file's through `deleteOrphans` (tombstone, delete, drop the tombstone).
 */
export async function sweepOrphans(bucket: R2Bucket, rpcOf: (shard: string) => FileRpc, validShard: (shard: string) => boolean, o: OrphanSweepOptions = {}): Promise<OrphanSweepPage> {
  const now = o.now ?? Date.now();
  const graceMs = o.graceMs ?? ORPHAN_GRACE_MS;
  const limit = Math.max(1, Math.min(ORPHAN_PAGE_MAX, Math.floor(o.limit ?? ORPHAN_PAGE_DEFAULT)));
  const page = await bucket.list({ limit, ...(o.cursor ? { cursor: o.cursor } : {}) });
  const out: OrphanSweepPage = { scanned: page.objects.length, foreign: 0, young: 0, orphans: [], deleted: 0, skipped: [], graceMs, cursor: page.truncated ? page.cursor : null, done: !page.truncated };
  const { groups, add } = grouped<R2Object>();
  for (const obj of page.objects) {
    const owner = ownerOf(obj.key);
    if (!owner || !validShard(owner.shard)) {
      out.foreign++;
      continue;
    }
    if (obj.uploaded.getTime() > now - youngest(owner.blob, graceMs)) {
      out.young++;
      continue;
    }
    add(owner, obj);
  }
  for (const { shard, blob, objs } of groups.values()) {
    const keys = objs.map((x) => x.key);
    try {
      const orphanKeys = await orphansOf(bucket, rpcOf(shard), shard, blob, keys, o.delete === true);
      if (o.delete) out.deleted += orphanKeys.length;
      const set = new Set(orphanKeys);
      for (const x of objs) if (set.has(x.key)) out.orphans.push({ key: x.key, shard, size: x.size, uploaded: x.uploaded.getTime() });
    } catch (e) {
      out.skipped.push({ shard, keys: keys.length, code: (e as { code?: string }).code ?? "Error", message: (e as Error).message });
    }
  }
  return out;
}

/** Keys per `files/orphans/delete` call. */
export const ORPHAN_DELETE_MAX = 100;

export interface OrphanDeleteResult {
  /** Objects deleted (each had no `_files` row when its shard claimed it). */
  deleted: Array<{ key: string; shard: string; size: number }>;
  /**
   * Keys left alone: `foreign` (not an Ember key), `gone` (no such object), `young` (newer than the grace period),
   * `referenced` (a `_files` row has this key: the object is a file's, never an orphan).
   */
  refused: Array<{ key: string; reason: "foreign" | "gone" | "young" | "referenced" }>;
  /** Shards that could not answer: their keys were left alone. */
  skipped: Array<{ shard: string; keys: number; code: string; message: string }>;
  graceMs: number;
}

/**
 * Deletes the orphans an admin picked (dashboard "R2 orphans", admin `POST /api/_ember/files/orphans/delete`). Nothing
 * from the listing is trusted: each key is checked again here (an Ember key of a valid shard, the object exists and is
 * older than the grace period), then its shard claims it only if no `_files` row has that key (`deleteOrphans`, the
 * same claim as the sweep), so a file that is referenced, or was uploaded again since the listing, is never deleted.
 */
export async function deleteOrphanKeys(bucket: R2Bucket, rpcOf: (shard: string) => FileRpc, validShard: (shard: string) => boolean, keys: readonly string[], o: { graceMs?: number; now?: number } = {}): Promise<OrphanDeleteResult> {
  const now = o.now ?? Date.now();
  const graceMs = o.graceMs ?? ORPHAN_GRACE_MS;
  const out: OrphanDeleteResult = { deleted: [], refused: [], skipped: [], graceMs };
  const { groups, add } = grouped<{ key: string; size: number }>();
  const unique = [...new Set(keys)];
  const heads = await Promise.all(unique.map((key) => (ownerOf(key) ? bucket.head(key) : Promise.resolve(null))));
  unique.forEach((key, i) => {
    const owner = ownerOf(key);
    const head = heads[i];
    if (!owner || !validShard(owner.shard)) out.refused.push({ key, reason: "foreign" });
    else if (!head) out.refused.push({ key, reason: "gone" });
    else if (head.uploaded.getTime() > now - youngest(owner.blob, graceMs)) out.refused.push({ key, reason: "young" });
    else add(owner, { key, size: head.size });
  });
  for (const { shard, blob, objs } of groups.values()) {
    try {
      const gone = new Set(await orphansOf(bucket, rpcOf(shard), shard, blob, objs.map((x) => x.key), true));
      for (const x of objs) {
        if (gone.has(x.key)) out.deleted.push({ key: x.key, shard, size: x.size });
        else out.refused.push({ key: x.key, reason: "referenced" });
      }
    } catch (e) {
      out.skipped.push({ shard, keys: objs.length, code: (e as { code?: string }).code ?? "Error", message: (e as Error).message });
    }
  }
  return out;
}
