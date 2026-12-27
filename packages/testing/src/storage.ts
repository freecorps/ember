// In-memory files for `@freecorps/ember-testing`: `ctx.storage` of actions and HTTP actions over the shard's real
// `_files` table (FileStore, as the Shard's file RPCs) and a Map in place of the R2 bucket, so ids, dedup, refcounts,
// `FileInUse` and the metadata (`sha256` lowercase hex, `size`, `contentType`, `state`) are the runtime's
// (packages/runtime/src/files.ts `actionStorage`; contracts.md "Files"). URLs are the proxy signer's
// (`http://ember.test/api/storage/get?...`) and `t.fetch` serves them, and the proxy PUT of `generateUploadUrl` tickets.

import { BlobBodies, blobContent, blobIdOf, blobUrls, checkFilePart, EmberError, FileStore, fileChanged, fileKey, fileMetadata, parseFileKey, proxyGetSignature, proxySigner, STORED_FILE_POLICY, serveBlob, storedFileHeaders, type ActionBlobs, type ActionStorage, type FileSigner, type SqlDriver, type StorableData, type StoredFile } from "@freecorps/ember-server";
import type { FileId } from "@freecorps/ember-values";
import type { FileRulesDefault } from "./held-run.ts";

export const STORAGE_ORIGIN = "http://ember.test";
const BASE_PATH = "/api/storage";
const SECRET = "ember-testing";

/** The test deployment's URL signer (proxy mode, absolute URLs on `STORAGE_ORIGIN`). */
export const testSigner: FileSigner = proxySigner({ secret: SECRET, baseUrl: STORAGE_ORIGIN, basePath: BASE_PATH });

/** Where convex-test (0.0.76) has its files: `<here>/<sha256>`, and `<here>/upload?token=…` to upload to. Suites stub `fetch` by it. */
const CONVEX_STORAGE = `https://some-deployment.convex.cloud${BASE_PATH}`;
/**
 * The URLs of `convexTest`: convex-test's, with the hash as `ctx.db.system` and the metadata have it (hex, as everywhere in Ember;
 * convex-test has it in base64, there and in the URL). They do not expire, as Convex's.
 */
export const convexSigner: FileSigner = {
  ...testSigner,
  putUrl(key, o) {
    const { url, headers } = testSigner.putUrl(key, o);
    return { url: `${CONVEX_STORAGE}/upload?${new URLSearchParams({ token: o.token, ...Object.fromEntries(new URL(url).searchParams) })}`, headers };
  },
  getUrl(key, o) {
    const file = parseFileKey(key);
    if (file?.kind !== "f") return testSigner.getUrl(key, o);
    return `${CONVEX_STORAGE}/${file.rest}${o.download ? `?${new URLSearchParams({ dl: o.download })}` : ""}`;
  },
};

/** The URLs of `v.blob()` bodies. */
export const testBlobUrls = blobUrls({ secret: SECRET, base: STORAGE_ORIGIN + BASE_PATH });

/** `sent`: by the client with the ticket for its key (as the `ember-written` mark of the runtime, the other way round). */
type Blob_ = { bytes: Uint8Array; contentType: string; sent?: true };

/** The harness's bucket: object key → bytes (shared by every shard, as one R2 bucket; keys carry the shard). */
export class MemoryBucket {
  readonly objects = new Map<string, Blob_>();
  clear(): void {
    this.objects.clear();
  }
}

async function toBytes(data: StorableData): Promise<Uint8Array> {
  if (typeof data === "string") return new TextEncoder().encode(data);
  // A copy with its own buffer of exactly these bytes (a Buffer's `.slice()` shares the pool).
  if (data instanceof Uint8Array) return new Uint8Array(data);
  if (data instanceof ArrayBuffer) return new Uint8Array(data.slice(0));
  if (data instanceof Blob) return new Uint8Array(await data.arrayBuffer());
  throw new EmberError("ValidationError", "ctx.storage.store: data must be a Uint8Array, ArrayBuffer, Blob or string");
}

async function sha256Hex(bytes: Uint8Array): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", bytes as Uint8Array<ArrayBuffer>));
  let s = "";
  for (const b of d) s += b.toString(16).padStart(2, "0");
  return s;
}

const storedFile = (storageId: string, sha256: string | null, contentType: string | null, o: Blob_): StoredFile => ({
  storageId,
  size: o.bytes.byteLength,
  sha256,
  // As the runtime: the row's type, else the object's (`application/octet-stream` when stored without one).
  contentType: contentType ?? o.contentType,
  get body() {
    return new Blob([o.bytes as Uint8Array<ArrayBuffer>]).stream();
  },
  arrayBuffer: async () => o.bytes.slice().buffer,
  text: async () => new TextDecoder().decode(o.bytes),
  blob: async () => new Blob([o.bytes as Uint8Array<ArrayBuffer>], { type: contentType ?? "" }),
});

/** `ctx.storage` of an action / HTTP action on `shard`. */
export function memoryStorage(opts: {
  shard: string;
  driver: () => SqlDriver;
  bucket: MemoryBucket;
  now: () => number;
  /** What to await before the shard's database is used (held-run.ts): `convexTest`'s open `t.run`. */
  wait?: (what: string) => Promise<void> | undefined;
  rules: FileRulesDefault;
  /** Told of each object `store` puts in the bucket. */
  added?: (key: string) => void;
}): ActionStorage {
  const files = () => FileStore.ofDriver(opts.driver(), { shard: () => opts.shard, signer: opts.rules.signer, fileIds: opts.rules.fileIds, deleteInUse: opts.rules.deleteInUse, ...(opts.rules.knownUploads ? { knownUploads: opts.rules.knownUploads } : {}), onDelete: (_id, found) => found !== "unnamed" && opts.rules.told("deleteInUse") });
  const tx = <T>(fn: (f: FileStore) => T): T => {
    const d = opts.driver();
    return d.transaction(() => fn(files()));
  };
  const ready = async (id: string, what: string) => {
    for (let w; (w = opts.wait?.(what)); ) await w;
    const row = files().live(id);
    const object = row?.state === "ready" ? opts.bucket.objects.get(row.key) : undefined;
    return row && object ? { row, object } : null;
  };
  return {
    async getUrl(id, o) {
      for (let w; (w = opts.wait?.("ctx.storage.getUrl")); ) await w;
      return files().getUrl(id, o ?? {}, opts.now());
    },
    async getMetadata(id) {
      for (let w; (w = opts.wait?.("ctx.storage.getMetadata")); ) await w;
      return files().getMetadata(id);
    },
    async get(id) {
      const f = await ready(id, "ctx.storage.get");
      return f && storedFile(id, f.row.sha256, f.row.contentType, f.object);
    },
    async open(id) {
      const f = await ready(id, "ctx.storage.open");
      if (!f) return null;
      const { size, sha256, contentType } = storedFile(id, f.row.sha256, f.row.contentType, f.object);
      return {
        storageId: id,
        size,
        sha256,
        contentType,
        async read(offset, length) {
          if (!checkFilePart(id, size, offset, length)) return new Uint8Array(0);
          // A ready file's key names its content (`fileKey`): an object that is there is the one that was opened.
          const o = opts.bucket.objects.get(f.row.key);
          if (!o) throw fileChanged(id);
          return o.bytes.slice(offset, offset + length);
        },
      };
    },
    async store(data, o) {
      const bytes = await toBytes(data);
      const sha = await sha256Hex(bytes);
      const key = fileKey(opts.shard, sha);
      const contentType = o?.contentType ?? (data instanceof Blob && data.type ? data.type : null);
      // Content-addressed: the same bytes are one object per shard (and one ready row, unless `fileIds` is "unique").
      for (let w; (w = opts.wait?.("ctx.storage.store")); ) await w;
      const there = opts.bucket.objects.get(key);
      const registered = tx((f) => f.register({ sha256: sha, size: bytes.byteLength, contentType, etag: null, ...(there ? { objectType: there.contentType } : {}), ...(o?.collect !== undefined ? { collect: o.collect } : {}) }, opts.now()).id) as FileId;
      if (there) opts.rules.told("fileIds");
      if (!opts.bucket.objects.has(key)) {
        opts.bucket.objects.set(key, { bytes, contentType: contentType ?? "application/octet-stream" });
        opts.added?.(key);
      }
      return registered;
    },
    async generateUploadUrl(o) {
      for (let w; (w = opts.wait?.("ctx.storage.generateUploadUrl")); ) await w;
      return tx((f) => f.generateUploadUrl(o ?? {}, opts.now()));
    },
    async delete(id, o) {
      for (let w; (w = opts.wait?.("ctx.storage.delete")); ) await w;
      tx((f) => f.delete(id, opts.now(), o));
      // The shard's alarm runs a GC turn right after (an explicit delete is due at once): so does the harness.
      collectFiles(opts.driver(), opts.shard, opts.bucket, opts.now(), opts.rules);
    },
  };
}

/** `ctx.blobs` of an action / HTTP action on `shard`. The bodies stay in the shard: there is no copy to a bucket to wait for. */
export function memoryBlobs(opts: { driver: () => SqlDriver; now: () => number; wait?: (what: string) => Promise<void> | undefined }): ActionBlobs {
  const bodies = () => BlobBodies.ofDriver(opts.driver(), { shard: () => null, blobUrls: testBlobUrls });
  return {
    async get(ref) {
      for (let w; (w = opts.wait?.("ctx.blobs.get")); ) await w;
      const b = bodies().read(blobIdOf(ref, "ctx.blobs.get"));
      return b?.bytes ? blobContent(b.text, b.bytes) : null;
    },
    async url(ref, o) {
      for (let w; (w = opts.wait?.("ctx.blobs.url")); ) await w;
      return bodies().url(ref, o, opts.now());
    },
  };
}

/**
 * A GC turn of a shard's files, as the Shard's alarm (FileStore `gcBegin` / `gcFinish`): rows deleted explicitly and
 * files left unreferenced past the grace period (24 h) go (unless the app keeps them), with their objects, and bodies of `v.blob()` fields past theirs (31 days).
 * Returns how many rows went.
 */
export function collectFiles(driver: SqlDriver, shard: string, bucket: MemoryBucket, now: number, rules: FileRulesDefault): number {
  const files = FileStore.ofDriver(driver, { shard: () => shard, signer: testSigner });
  const bodies = BlobBodies.ofDriver(driver, { shard: () => shard });
  let n = 0;
  for (let due; (due = bodies.due(now, 100)).length; ) n += driver.transaction(() => bodies.collected(due));
  if (rules.unreferenced === "keep" && driver.transaction(() => files.keepDue(now))) rules.told("unreferenced");
  for (;;) {
    const due = driver.transaction(() => files.gcBegin(now));
    if (!due.length) return n;
    for (const d of due) if (d.deleteObject) bucket.objects.delete(d.key);
    driver.transaction(() => files.gcFinish(due.map((d) => d.id)));
    n += due.length;
  }
}

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json", ...STORED_FILE_POLICY } });
const fail = (status: number, code: string, message: string) => json({ ok: false, error: { code, message } }, status);

/**
 * `t.fetch` of the storage endpoints, as the runtime's proxy mode (`handleStorageRequest`): `GET /api/storage/get`
 * (the URLs of `getUrl`, signature and expiry checked against the test clock), `PUT /api/storage/put` (a
 * `generateUploadUrl` ticket's URL) and `POST /api/storage/confirm` (`{ shard, storageId, token }`: hashes the
 * upload, moves it to its content-addressed key and marks it ready). `byHash`: `convexSigner`'s URLs too. Null for any other path.
 */
export async function serveStorage(
  request: Request,
  url: URL,
  o: { bucket: MemoryBucket; byHash: boolean; driverOf: (shard: string) => SqlDriver | null; now: () => number; collect: (shard: string) => void },
): Promise<Response | null> {
  if (!url.pathname.startsWith(`${BASE_PATH}/`)) return null;
  const route = url.pathname.slice(BASE_PATH.length + 1);
  const target = (shard: string, id: string, token: string) => {
    const driver = shard ? o.driverOf(shard) : null;
    if (!driver) return null;
    const files = FileStore.ofDriver(driver, { shard: () => shard, signer: testSigner });
    try {
      return { driver, files, row: files.uploadTarget(id, token) };
    } catch {
      return null;
    }
  };

  const send = (obj: Blob_, type: string, download: string) => {
    const headers = new Headers({ ...storedFileHeaders(type || obj.contentType, download), "content-length": String(obj.bytes.byteLength) });
    return new Response(request.method === "HEAD" ? null : (obj.bytes.slice() as Uint8Array<ArrayBuffer>), { headers });
  };

  if (o.byHash && /^[0-9a-f]{64}$/.test(route)) {
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method_not_allowed", "use GET");
    const obj = [...o.bucket.objects].find(([key]) => parseFileKey(key)?.rest === route)?.[1];
    return obj ? send(obj, "", url.searchParams.get("dl") ?? "") : fail(404, "not_found", "no such file");
  }

  if (route === "get") {
    if (request.method !== "GET" && request.method !== "HEAD") return fail(405, "method_not_allowed", "use GET");
    const key = url.searchParams.get("k") ?? "";
    const exp = Number(url.searchParams.get("exp"));
    const ct = url.searchParams.get("ct") ?? "";
    const dl = url.searchParams.get("dl") ?? "";
    if (!key || !Number.isFinite(exp) || url.searchParams.get("sig") !== proxyGetSignature(SECRET, key, exp, ct, dl)) return fail(403, "bad_signature", "invalid signature");
    if (exp * 1000 < o.now()) return fail(403, "expired", "the URL has expired");
    const obj = o.bucket.objects.get(key);
    if (!obj) return fail(404, "not_found", "no such file");
    return send(obj, ct, dl);
  }

  if (route === "blob") {
    const r = await serveBlob(request, url.searchParams, {
      secrets: [SECRET],
      equal: (a, b) => a === b,
      now: o.now(),
      read: async (t) => {
        const driver = o.driverOf(t.shard);
        return driver && (BlobBodies.ofDriver(driver, { shard: () => t.shard }).read(t.id)?.bytes ?? null);
      },
    });
    return r instanceof Response ? r : fail(...r);
  }

  if (route === "put" || (o.byHash && route === "upload")) {
    if (request.method !== "PUT") return fail(405, "method_not_allowed", "use PUT");
    const id = url.searchParams.get("id") ?? "";
    const t = target(url.searchParams.get("shard") ?? "", id, url.searchParams.get("token") ?? "");
    if (!t) return fail(404, "FileNotFound", `Upload ${id} not found`);
    if (t.row.state !== "pending") return fail(409, "not_pending", `upload ${id} is ${t.row.state}`);
    if (t.row.multipart) return fail(400, "bad_request", "this upload is multipart (not emulated by @freecorps/ember-testing)");
    const bytes = new Uint8Array(await request.arrayBuffer());
    if (t.row.size !== null && bytes.byteLength !== t.row.size) return fail(400, "size_mismatch", `content-length ${bytes.byteLength}, expected ${t.row.size}`);
    // As R2's put with `sha256`: a body that does not match is refused before the write, so it never replaces the
    // object the declared hash names (shared by content with files already ready).
    if (t.row.sha256 && (await sha256Hex(bytes)) !== t.row.sha256) return fail(400, "checksum_mismatch", "the uploaded content does not match its sha256");
    o.bucket.objects.set(t.row.key, { bytes, contentType: t.row.contentType ?? request.headers.get("content-type") ?? "application/octet-stream", sent: true });
    return json({ ok: true, etag: null });
  }

  if (route === "confirm") {
    if (request.method !== "POST") return fail(405, "method_not_allowed", "use POST");
    let body: { shard?: unknown; storageId?: unknown; token?: unknown };
    try {
      body = (await request.json()) as typeof body;
    } catch {
      return fail(400, "bad_request", "body must be a JSON object");
    }
    const shard = typeof body?.shard === "string" ? body.shard : "";
    const id = typeof body?.storageId === "string" ? body.storageId : "";
    const token = typeof body?.token === "string" ? body.token : "";
    if (!shard || !id || !token) return fail(400, "bad_request", "expected {shard, storageId, token}");
    const t = target(shard, id, token);
    if (!t) return fail(404, "FileNotFound", `Upload ${id} not found`);
    if (t.row.state === "ready") return o.bucket.objects.has(t.row.key) ? json({ ok: true, file: fileMetadata(t.row) }) : fail(409, "object_lost", `the bytes of file ${id} are not stored any more: upload them again`);
    if (t.row.state !== "pending") return fail(409, "upload_failed", `upload ${id} is ${t.row.state}`);
    const obj = o.bucket.objects.get(t.row.key);
    if (!obj?.sent) return fail(409, "not_uploaded", "the object has not been uploaded yet");
    const sha = await sha256Hex(obj.bytes);
    const key = fileKey(shard, sha);
    const refused = (code: string, message: string) => {
      // As the runtime: an object at its content-addressed key may be another file's, so it is for the shard's GC.
      if (parseFileKey(t.row.key)?.kind !== "f") o.bucket.objects.delete(t.row.key);
      t.driver.transaction(() => t.files.markFailed(id, o.now()));
      o.collect(shard);
      return fail(400, code, message);
    };
    if (t.row.size !== null && obj.bytes.byteLength !== t.row.size) return refused("size_mismatch", `uploaded ${obj.bytes.byteLength} bytes, expected ${t.row.size}`);
    if (t.row.sha256 && sha !== t.row.sha256) return refused("checksum_mismatch", "the uploaded content does not match its sha256");
    if (key !== t.row.key) {
      if (!o.bucket.objects.has(key)) o.bucket.objects.set(key, { bytes: obj.bytes, contentType: obj.contentType });
      o.bucket.objects.delete(t.row.key);
    }
    const ready = t.driver.transaction(() => t.files.markReady(id, { size: obj.bytes.byteLength, etag: null, sha256: sha, key, contentType: obj.contentType }, o.now()));
    return json({ ok: true, file: fileMetadata(ready) });
  }

  return fail(404, "not_found", `${url.pathname} is not emulated by @freecorps/ember-testing (get, put and confirm are)`);
}
