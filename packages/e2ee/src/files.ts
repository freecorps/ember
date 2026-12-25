/**
 * `@freecorps/ember-e2ee/files`: encrypted files in R2 (docs/design/e2ee.md §9.2 `files`, PR 8). The server stores
 * and serves opaque bytes; the key of each file (its File DEK) travels only inside the document that references it.
 *
 * ## Sealed object (`EMBERF2`)
 * `header ‖ chunk₀ ‖ … ‖ chunkₙ₋₁`, `n = max(1, ⌈size / chunkSize⌉)`, 1 MiB of plaintext per chunk (the last one
 * shorter; an empty file is one empty chunk), so `sealedSize = 68 + size + 16·n` is known before the first byte.
 * - `header` (68 bytes) = `"EMBERF2\0" ‖ fid (16 random bytes) ‖ u32 chunkSize ‖ u64 size ‖ kc`. From the File DEK:
 *   `prk = HKDF-Extract(salt = fid, DEK)`, `encKey` / `commitKey` under `ember-e2ee:v1:file:*` (`commit.ts`, the
 *   construction links, vaults and backups share), and `kc = HMAC(commitKey, "ember-e2ee:v1:file:commit" ‖ 0x00 ‖
 *   the first 36 bytes)`: the header commits to the key (a file opens under one key only: AES-GCM alone does not).
 * - chunk `i` = AES-256-GCM under `encKey`, nonce `0x000000 ‖ u64 i ‖ u8 last` (a fresh `encKey` per file: each nonce
 *   is used once, and the sealer takes each index exactly once, in order), AAD = `"ember-e2ee:v1:file-chunk" ‖ 0x00 ‖
 *   fid ‖ u64 i ‖ u64 n ‖ u8 last ‖ SHA-256(header)`. A chunk moved to another index (reordering), taken from another
 *   file (another `fid` and key), a file cut short (the reader expects `n` chunks, the last one flagged), a dropped
 *   final chunk (the one before it is not flagged `last`) or any flipped bit fails, as `E2eeDecryptFailed { stage:
 *   "file" }` (one indistinguishable error).
 *
 * ## The reference (`E2eeFileRef`, inside the document's encrypted fields)
 * `{ v: 1, id, key, fid, chunk, size, sha256, name?, type?, thumb? }`: the storage id (a `v.file()`, so the client plugin
 * puts it in `_e2ee.files` and the server's refcount/GC keep working), the File DEK, the header's parameters, the
 * SHA-256 of the whole sealed object (= the `_files.sha256` the server computes) and, encrypted with the rest, the name,
 * the MIME type and a thumbnail made on the client. The server sees the sealed size, never these.
 * - **Range reads** need nothing but the reference: the reader rebuilds the expected header (and its hash, bound in every
 *   chunk's AAD) and fetches only the chunks that cover the range (`fileRange`, `readFileRange`, `fetchFileRange`).
 * - **Sharing is O(1):** sharing the document (its DEK wrapped in the doc envelope, or one grant row, `grants.ts`)
 *   shares the reference and so the file; nothing is re-uploaded or re-encrypted.
 * - **Who could forge a file:** only someone holding the File DEK (a member, or a grantee of the document) can make
 *   chunks that authenticate; the full reads (`openFileBytes`, `decryptFileStream`) also check `sha256`, which only a
 *   writer with the Scope Key can change (it lives in the sealed document). A range read checks the chunks it reads,
 *   not `sha256` (it never sees the whole object): a grantee colluding with the server could swap the object for one
 *   with other chunks under the same key. Read the whole file when that matters.
 * - **GC:** deleting (or re-sealing without) the document drops the id from `_e2ee.files`, the refcount falls, and the
 *   shard's GC removes the object after its grace, as for any file.
 *
 * ## Upload
 * `uploadEncryptedFile(client, source)`: up to 32 MiB (sealed) in memory through `client.files.upload`; above it, an
 * R2 multipart upload of the server's part size (10 MiB by default) with the sealed bytes produced chunk by chunk from
 * a `Blob` or a stream: at most `(concurrency + 1) × partSize` in memory, never the whole file (a part size above
 * 32 MiB is refused unless the file needs it to fit R2's 10,000 parts, up to twice the minimal size as the server's plan
 * gives; more parts than that: refused). Each part is sealed
 * once and kept until it is sent, so a retried part resends the same bytes (re-encrypting under the counter nonce from
 * a source that changed would reuse a nonce).
 *
 * PR 7's runners (`sealFileBlob`, `EMBERF1`) seal each chunk as its own envelope under the scope key for bare
 * `v.file()` fields; `sealedFileFormat` tells the two apart. Since #203 the runners write this format wherever the
 * schema holds an `E2eeFileRef` (a new File DEK on every re-seal; an `EMBERF1` bare id upgraded where a reference fits).
 */
import { sha256 as nobleSha256 } from "@noble/hashes/sha2.js";
import { redirected, v } from "@freecorps/ember-values";
import { commitLabels, commitment, committingKeys } from "./commit.ts";
import { aesGcmDecrypt, aesGcmEncrypt, GCM_TAG_LENGTH } from "./crypto/aes.ts";
import { concat, constantTimeEqual, hex, i2osp, utf8, zeroize, type Bytes } from "./crypto/bytes.ts";
import { sha256 } from "./crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "./crypto/provider.ts";
import { decryptFailed, fail, guardRead, invalidInput, isOwnErrorCode } from "./errors.ts";

/** Plaintext bytes per chunk (the default and the maximum). */
export const FILE_CHUNK_SIZE = 1 << 20;
/** The content type sealed objects are stored under: the real one is inside the reference. */
export const E2EE_FILE_CONTENT_TYPE = "application/vnd.ember.e2ee-file";
/** The sealed object's first 8 bytes. */
export const FILE_MAGIC = "EMBERF2\0";
/** Header bytes (`sealedSize = FILE_HEADER_LENGTH + size + 16 · chunks`). */
export const FILE_HEADER_LENGTH = 68;

export const FILE_LIMITS = Object.freeze({
  minChunkSize: 1024,
  maxChunkSize: FILE_CHUNK_SIZE,
  /** 4 TiB: under R2's 5 TiB object limit with the chunks' overhead. */
  maxSize: 4 * 1024 ** 4,
  /** A thumbnail's bytes (it travels inside the document, whose payload is capped at 2 MiB). */
  thumbnail: 64 * 1024,
  /** UTF-16 units of `name` / `type`. */
  name: 1024,
  type: 255,
  /** Sealed bytes up to which `uploadEncryptedFile` uploads in one request from memory. */
  multipartThreshold: 32 * 1024 * 1024,
});

const FID_LENGTH = 16;
const KEY_LENGTH = 32;
const CORE_LENGTH = 36;
const MAGIC = utf8(FILE_MAGIC);
const COMMIT = commitLabels("ember-e2ee:v1:file");
const CHUNK_LABEL = utf8("ember-e2ee:v1:file-chunk");

export type E2eeThumbnail = { type: string; data: Uint8Array; width: number; height: number };

/** What a document's encrypted fields hold for a file. */
export type E2eeFileRef = {
  v: 1;
  /** The storage id (`v.file()`): in `_e2ee.files`, refcounted, collected after the last reference goes. */
  id: string;
  /** The File DEK (32 bytes). */
  key: Uint8Array;
  /** The header's random file id (16 bytes). */
  fid: Uint8Array;
  /** Plaintext bytes per chunk. */
  chunk: number;
  /** Plaintext size. */
  size: number;
  /** SHA-256 (lowercase hex) of the whole sealed object. */
  sha256: string;
  name?: string;
  type?: string;
  thumb?: E2eeThumbnail;
};

/**
 * The validator of an `E2eeFileRef` field, for a table's schema: `attachment: e2eeFileRefValidator` (inside
 * `.e2ee({ fields })`), or `v.array(e2eeFileRefValidator)`. Its `id` is a `v.file()`, so the client plugin binds it in
 * `_e2ee.files` and the server counts it.
 */
export const e2eeFileRefValidator = v.object({
  v: v.literal(1),
  id: v.file(),
  key: v.bytes(),
  fid: v.bytes(),
  chunk: v.number(),
  size: v.number(),
  sha256: v.string(),
  name: v.optional(v.string()),
  type: v.optional(v.string()),
  thumb: v.optional(v.object({ type: v.string(), data: v.bytes(), width: v.number(), height: v.number() })),
});

/** A sealed file before it has a storage id: what `sealFile*` give, and `fileRef` completes. */
export type E2eeSealedFile = {
  key: Bytes;
  fid: Bytes;
  chunk: number;
  size: number;
  /** Bytes of the sealed object. */
  sealedSize: number;
};

/** The sizes of a file of `size` plaintext bytes in `chunk`-byte chunks. */
export function sealedFileSize(size: number, chunk = FILE_CHUNK_SIZE): number {
  checkGeometry(size, chunk);
  return FILE_HEADER_LENGTH + size + GCM_TAG_LENGTH * chunkCount(size, chunk);
}

/** `EMBERF2` (this module), `EMBERF1` (PR 7's runner) or null, from a sealed object's first bytes. */
export function sealedFileFormat(head: Uint8Array): "EMBERF2" | "EMBERF1" | null {
  if (!(head instanceof Uint8Array) || head.length < 8) return null;
  const m = String.fromCharCode(...head.subarray(0, 8));
  return m === FILE_MAGIC ? "EMBERF2" : m === "EMBERF1\0" ? "EMBERF1" : null;
}

// ------------------------------------------------------------------------------------------------ core

const chunkCount = (size: number, chunk: number): number => Math.max(1, Math.ceil(size / chunk));

function checkGeometry(size: unknown, chunk: unknown): void {
  if (!Number.isSafeInteger(chunk) || (chunk as number) < FILE_LIMITS.minChunkSize || (chunk as number) > FILE_LIMITS.maxChunkSize) throw invalidInput("file", "range");
  if (!Number.isSafeInteger(size) || (size as number) < 0 || (size as number) > FILE_LIMITS.maxSize) throw invalidInput("file", "range");
}

/** The per-file keys, header and chunk framing: one instance per file and direction. */
class FileCipher {
  readonly header: Bytes;
  readonly count: number;
  private readonly headerHash: Bytes;
  private encKey: Bytes;

  constructor(
    key: Uint8Array,
    readonly fid: Uint8Array,
    readonly chunk: number,
    readonly size: number,
    private readonly provider: CryptoProvider | undefined,
  ) {
    checkGeometry(size, chunk);
    if (!(key instanceof Uint8Array) || key.length !== KEY_LENGTH) throw invalidInput("key", "length");
    if (!(fid instanceof Uint8Array) || fid.length !== FID_LENGTH) throw invalidInput("file", "format");
    this.count = chunkCount(size, chunk);
    const keys = committingKeys(key, fid, COMMIT);
    const core = concat(MAGIC, fid, i2osp(chunk, 4), i2osp(size, 8));
    this.header = concat(core, commitment(keys, COMMIT, core));
    zeroize(keys.commitKey);
    this.encKey = keys.encKey;
    this.headerHash = sha256(this.header);
  }

  /** Plaintext bytes of chunk `i`. */
  plainLength(i: number): number {
    return i < this.count - 1 ? this.chunk : this.size - (this.count - 1) * this.chunk;
  }

  /** Byte offset of chunk `i` in the sealed object. */
  offset(i: number): number {
    return FILE_HEADER_LENGTH + i * (this.chunk + GCM_TAG_LENGTH);
  }

  private frame(i: number): { iv: Bytes; aad: Bytes } {
    const last = i === this.count - 1 ? 1 : 0;
    return { iv: concat(new Uint8Array(3), i2osp(i, 8), Uint8Array.of(last)), aad: concat(CHUNK_LABEL, Uint8Array.of(0), this.fid, i2osp(i, 8), i2osp(this.count, 8), Uint8Array.of(last), this.headerHash) };
  }

  seal(i: number, plain: Uint8Array): Promise<Bytes> {
    const { iv, aad } = this.frame(i);
    return aesGcmEncrypt(this.encKey, iv, plain, aad, this.provider ? { provider: this.provider } : {});
  }

  /** Chunk `i`'s plaintext; any failure (size, tag) is `E2eeDecryptFailed { stage: "file" }`. */
  async open(i: number, sealed: Uint8Array): Promise<Bytes> {
    if (i < 0 || i >= this.count || sealed.length !== this.plainLength(i) + GCM_TAG_LENGTH) throw decryptFailed({ stage: "file" });
    const { iv, aad } = this.frame(i);
    try {
      return await aesGcmDecrypt(this.encKey, iv, sealed, aad, this.provider ? { provider: this.provider } : {});
    } catch {
      throw decryptFailed({ stage: "file" });
    }
  }

  close(): void {
    zeroize(this.encKey);
    this.encKey = new Uint8Array(KEY_LENGTH);
  }
}

/** The plaintext of a source, as exact chunks (`Blob` slices are read one at a time: never the whole file). */
type Source = Blob | Uint8Array | ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>;

function sizeOf(source: Source, size: number | undefined): number {
  if (source instanceof Uint8Array) return source.length;
  if (typeof Blob !== "undefined" && source instanceof Blob) return source.size;
  if (size === undefined) throw invalidInput("file", "length");
  return size;
}

async function* plainChunks(source: Source, size: number, chunk: number, upstream?: Upstream): AsyncGenerator<Uint8Array> {
  const n = chunkCount(size, chunk);
  const want = (i: number) => (i < n - 1 ? chunk : size - (n - 1) * chunk);
  if (source instanceof Uint8Array) {
    for (let i = 0; i < n; i++) yield source.subarray(i * chunk, i * chunk + want(i));
    return;
  }
  if (typeof Blob !== "undefined" && source instanceof Blob) {
    for (let i = 0; i < n; i++) yield new Uint8Array(await source.slice(i * chunk, i * chunk + want(i)).arrayBuffer());
    return;
  }
  // A stream: re-cut what it gives into exact chunks; it must give exactly `size` bytes.
  const iterable: AsyncIterable<Uint8Array> =
    typeof (source as ReadableStream<Uint8Array>).getReader === "function" ? streamIterable(source as ReadableStream<Uint8Array>, upstream) : (source as AsyncIterable<Uint8Array>);
  let buf = new Uint8Array(want(0));
  let at = 0;
  let i = 0;
  for await (const piece of iterable) {
    if (!(piece instanceof Uint8Array)) throw invalidInput("file", "type");
    let p = 0;
    while (p < piece.length) {
      // The last chunk is full and bytes remain: more than `size`.
      if (at === buf.length) throw invalidInput("file", "length");
      const take = Math.min(buf.length - at, piece.length - p);
      buf.set(piece.subarray(p, p + take), at);
      at += take;
      p += take;
      if (at === buf.length && i < n - 1) {
        yield buf;
        i++;
        buf = new Uint8Array(want(i));
        at = 0;
      }
    }
  }
  if (i !== n - 1 || at !== buf.length) throw invalidInput("file", "length");
  yield buf;
}

/**
 * Set while a stream source is read: cancels its reader. A consumer that cancels must call it BEFORE it waits for the
 * generators to return: a generator parked in `reader.read()` of a stalled source only returns once that read settles.
 */
type Upstream = { cancel?: (reason?: unknown) => Promise<void> };

async function* streamIterable(stream: ReadableStream<Uint8Array>, upstream?: Upstream): AsyncGenerator<Uint8Array> {
  const reader = stream.getReader();
  if (upstream) upstream.cancel = (reason) => reader.cancel(reason).catch(() => undefined);
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return;
      yield r.value;
    }
  } finally {
    reader.releaseLock();
  }
}

export type SealFileOptions = {
  /** Plaintext bytes (required for a stream; a `Blob` or bytes know theirs). */
  size?: number;
  /** Plaintext bytes per chunk (default and maximum 1 MiB, at least 1 KiB). */
  chunkSize?: number;
  provider?: CryptoProvider;
};

/** A new File DEK and file id, and the cipher for them. */
function newCipher(source: Source, o: SealFileOptions): { info: E2eeSealedFile; cipher: FileCipher } {
  const opts = guardRead(() => ({ size: o.size, chunkSize: o.chunkSize, provider: o.provider }), () => invalidInput("file", "type"));
  const size = sizeOf(source, opts.size);
  const chunk = opts.chunkSize ?? FILE_CHUNK_SIZE;
  checkGeometry(size, chunk);
  const key = randomBytes(KEY_LENGTH);
  const fid = randomBytes(FID_LENGTH);
  const cipher = new FileCipher(key, fid, chunk, size, opts.provider);
  return { info: { key, fid, chunk, size, sealedSize: sealedFileSize(size, chunk) }, cipher };
}

/**
 * The sealed object as pieces (the header, then each chunk), each chunk sealed once, in order. `onPiece` sees every
 * piece (the running SHA-256).
 */
async function* sealedPieces(source: Source, info: E2eeSealedFile, cipher: FileCipher, upstream?: Upstream): AsyncGenerator<Bytes> {
  try {
    yield cipher.header;
    let i = 0;
    for await (const plain of plainChunks(source, info.size, info.chunk, upstream)) yield await cipher.seal(i++, plain);
  } finally {
    cipher.close();
  }
}

/**
 * Seals a file in memory: the sealed object, its SHA-256 and the new key (for small files, the server's zero-access
 * flows, tests). Zeroize `file.key` once it is in the document (or let the document own it).
 */
export async function sealFileBytes(source: Blob | Uint8Array, o: SealFileOptions = {}): Promise<{ sealed: Bytes; sha256: string; file: E2eeSealedFile }> {
  const { info, cipher } = newCipher(source, o);
  const out = new Uint8Array(info.sealedSize);
  let at = 0;
  for await (const piece of sealedPieces(source, info, cipher)) {
    out.set(piece, at);
    at += piece.length;
  }
  if (at !== info.sealedSize) throw fail("E2eeCryptoFailed", { stage: "internal" });
  return { sealed: out, sha256: hex(sha256(out)), file: info };
}

/**
 * Seals a file as a stream of sealed bytes (never the whole file in memory): `stream` gives the sealed object,
 * `sha256` resolves once it has been read to its end.
 */
export function sealFileStream(source: Source, o: SealFileOptions = {}): { stream: ReadableStream<Uint8Array>; sha256: Promise<string>; file: E2eeSealedFile } {
  const { info, cipher } = newCipher(source, o);
  const hash = nobleSha256.create();
  let done!: (h: string) => void;
  let failed!: (e: unknown) => void;
  const digest = new Promise<string>((res, rej) => ((done = res), (failed = rej)));
  digest.catch(() => undefined);
  const upstream: Upstream = {};
  const pieces = sealedPieces(source, info, cipher, upstream);
  const stream = new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const r = await pieces.next();
        if (r.done) {
          done(hex(hash.digest()));
          controller.close();
          return;
        }
        hash.update(r.value);
        controller.enqueue(r.value);
      } catch (e) {
        failed(e);
        controller.error(e);
      }
    },
    async cancel(reason) {
      failed(invalidInput("file", "length"));
      // The source first: a pull parked in its `read()` would hold `pieces.return` until the source gives more.
      await upstream.cancel?.(reason);
      await pieces.return(undefined);
    },
  });
  return { stream, sha256: digest, file: info };
}

/** The reference a document stores, once the sealed object has a storage id. */
export function fileRef(file: E2eeSealedFile, stored: { storageId: string; sha256: string }, meta: { name?: string; type?: string; thumb?: E2eeThumbnail } = {}): E2eeFileRef {
  const ref: E2eeFileRef = { v: 1, id: stored.storageId, key: file.key, fid: file.fid, chunk: file.chunk, size: file.size, sha256: stored.sha256 };
  if (meta.name !== undefined) ref.name = meta.name;
  if (meta.type !== undefined) ref.type = meta.type;
  if (meta.thumb !== undefined) ref.thumb = meta.thumb;
  return checkRef(ref);
}

/** Checks a reference's shape (a decrypted document is authenticated, but its fields are still data). */
function checkRef(ref: unknown): E2eeFileRef {
  const r = guardRead(
    () => {
      const x = ref as E2eeFileRef;
      return { v: x.v, id: x.id, key: x.key, fid: x.fid, chunk: x.chunk, size: x.size, sha256: x.sha256, name: x.name, type: x.type, thumb: x.thumb };
    },
    () => invalidInput("file", "type"),
  );
  if (typeof ref !== "object" || ref === null || r.v !== 1) throw invalidInput("file", "format");
  if (typeof r.id !== "string" || r.id.length === 0 || r.id.length > 128) throw invalidInput("file", "format");
  if (!(r.key instanceof Uint8Array) || r.key.length !== KEY_LENGTH) throw invalidInput("key", "length");
  if (!(r.fid instanceof Uint8Array) || r.fid.length !== FID_LENGTH) throw invalidInput("file", "format");
  checkGeometry(r.size, r.chunk);
  if (typeof r.sha256 !== "string" || !/^[0-9a-f]{64}$/.test(r.sha256)) throw invalidInput("file", "format");
  if (r.name !== undefined && (typeof r.name !== "string" || r.name.length > FILE_LIMITS.name)) throw invalidInput("file", "format");
  if (r.type !== undefined && (typeof r.type !== "string" || r.type.length > FILE_LIMITS.type)) throw invalidInput("file", "format");
  if (r.thumb !== undefined) checkThumb(r.thumb);
  return ref as E2eeFileRef;
}

function checkThumb(t: unknown): void {
  const x = t as E2eeThumbnail;
  if (typeof t !== "object" || t === null || typeof x.type !== "string" || x.type.length > FILE_LIMITS.type) throw invalidInput("thumbnail", "format");
  if (!(x.data instanceof Uint8Array) || x.data.length > FILE_LIMITS.thumbnail) throw invalidInput("thumbnail", "length");
  if (!Number.isSafeInteger(x.width) || !Number.isSafeInteger(x.height) || x.width < 1 || x.height < 1 || x.width > 4096 || x.height > 4096) throw invalidInput("thumbnail", "range");
}

/** A reader for one reference: the cipher and the expected header (copied out of the caller's object once). */
function readerOf(ref: E2eeFileRef, provider?: CryptoProvider): { cipher: FileCipher; sha: string; sealedSize: number } {
  const r = checkRef(ref);
  const cipher = new FileCipher(new Uint8Array(r.key), new Uint8Array(r.fid), r.chunk, r.size, provider);
  return { cipher, sha: r.sha256, sealedSize: sealedFileSize(r.size, r.chunk) };
}

/** Opens a whole sealed object (header, every chunk, its length and SHA-256): the plaintext. */
export async function openFileBytes(sealed: Uint8Array, ref: E2eeFileRef, o: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  if (!(sealed instanceof Uint8Array)) throw invalidInput("file", "type");
  const { cipher, sha, sealedSize } = readerOf(ref, o.provider);
  try {
    const bytes = new Uint8Array(sealed);
    if (bytes.length !== sealedSize || !constantTimeEqual(bytes.subarray(0, FILE_HEADER_LENGTH), cipher.header) || hex(sha256(bytes)) !== sha) throw decryptFailed({ stage: "file" });
    const out = new Uint8Array(cipher.size);
    for (let i = 0; i < cipher.count; i++) {
      const plain = await cipher.open(i, bytes.subarray(cipher.offset(i), cipher.offset(i) + cipher.plainLength(i) + GCM_TAG_LENGTH));
      out.set(plain, i * cipher.chunk);
    }
    return out;
  } finally {
    cipher.close();
  }
}

/**
 * Decrypts a sealed object as it streams (never the whole file in memory). Each chunk is authenticated before its
 * plaintext is enqueued; the stream errors (`E2eeDecryptFailed { stage: "file" }`) on a bad chunk, a wrong header, a
 * missing or extra byte, or, at the very end, a SHA-256 that is not the reference's. A consumer that must not act on any
 * byte before the whole object is verified waits for the stream to close (or uses `openFileBytes`).
 */
export function decryptFileStream(source: ReadableStream<Uint8Array> | AsyncIterable<Uint8Array>, ref: E2eeFileRef, o: { provider?: CryptoProvider } = {}): ReadableStream<Uint8Array> {
  const { cipher, sha } = readerOf(ref, o.provider);
  const hash = nobleSha256.create();
  async function* plain(): AsyncGenerator<Uint8Array> {
    try {
      const it = typeof (source as ReadableStream<Uint8Array>).getReader === "function" ? streamIterable(source as ReadableStream<Uint8Array>) : (source as AsyncIterable<Uint8Array>);
      // Exact frames: the header, then each chunk's sealed length.
      const frame = (i: number) => (i < 0 ? FILE_HEADER_LENGTH : cipher.plainLength(i) + GCM_TAG_LENGTH);
      let i = -1;
      let buf = new Uint8Array(frame(-1));
      let at = 0;
      for await (const piece of it) {
        if (!(piece instanceof Uint8Array)) throw decryptFailed({ stage: "file" });
        hash.update(piece);
        let p = 0;
        while (p < piece.length) {
          if (i >= cipher.count) throw decryptFailed({ stage: "file" });
          const take = Math.min(buf.length - at, piece.length - p);
          buf.set(piece.subarray(p, p + take), at);
          at += take;
          p += take;
          if (at < buf.length) continue;
          if (i < 0) {
            if (!constantTimeEqual(buf, cipher.header)) throw decryptFailed({ stage: "file" });
          } else yield await cipher.open(i, buf);
          i++;
          if (i >= cipher.count) {
            buf = new Uint8Array(0);
            at = 0;
            // Anything after the last chunk is caught above (`i >= count` with bytes left).
            if (p < piece.length) throw decryptFailed({ stage: "file" });
            break;
          }
          buf = new Uint8Array(frame(i));
          at = 0;
        }
      }
      if (i !== cipher.count || hex(hash.digest()) !== sha) throw decryptFailed({ stage: "file" });
    } finally {
      cipher.close();
    }
  }
  const gen = plain();
  return new ReadableStream<Uint8Array>({
    async pull(controller) {
      try {
        const r = await gen.next();
        if (r.done) controller.close();
        else controller.enqueue(r.value);
      } catch (e) {
        controller.error(isOwnErrorCode(e, "E2eeInvalidInput") ? e : decryptFailed({ stage: "file" }));
      }
    },
    async cancel() {
      await gen.return(undefined);
    },
  });
}

/** The sealed bytes `[from, to)` that hold plaintext `[start, end)`, and the chunks they span. */
export function fileRange(ref: Pick<E2eeFileRef, "size" | "chunk">, start: number, end: number): { from: number; to: number; first: number; last: number } {
  checkGeometry(ref.size, ref.chunk);
  if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 0 || end < start || end > ref.size) throw invalidInput("range", "range");
  const count = chunkCount(ref.size, ref.chunk);
  const first = Math.min(count - 1, Math.floor(start / ref.chunk));
  const last = end === start ? first : Math.min(count - 1, Math.floor((end - 1) / ref.chunk));
  const step = ref.chunk + GCM_TAG_LENGTH;
  const lastLen = (last < count - 1 ? ref.chunk : ref.size - (count - 1) * ref.chunk) + GCM_TAG_LENGTH;
  return { from: FILE_HEADER_LENGTH + first * step, to: FILE_HEADER_LENGTH + last * step + lastLen, first, last };
}

/**
 * Plaintext `[start, end)` of a file, fetching only the chunks that cover it: `fetchBytes(from, to)` returns the sealed
 * bytes `[from, to)` (an R2 `get` with a range, an HTTP `Range` request: `fetchFileRange`). Each chunk read is
 * authenticated at its position; the file's SHA-256 is not (see the module notes).
 */
export async function readFileRange(ref: E2eeFileRef, start: number, end: number, fetchBytes: (from: number, to: number) => Promise<Uint8Array>, o: { provider?: CryptoProvider } = {}): Promise<Bytes> {
  const { cipher } = readerOf(ref, o.provider);
  try {
    const r = fileRange(ref, start, end);
    const got = await fetchBytes(r.from, r.to);
    if (!(got instanceof Uint8Array) || got.length !== r.to - r.from) throw decryptFailed({ stage: "file" });
    const parts: Bytes[] = [];
    for (let i = r.first; i <= r.last; i++) {
      const at = cipher.offset(i) - r.from;
      parts.push(await cipher.open(i, got.subarray(at, at + cipher.plainLength(i) + GCM_TAG_LENGTH)));
    }
    const all = concat(...parts);
    const skip = start - r.first * cipher.chunk;
    return all.slice(skip, skip + (end - start));
  } finally {
    cipher.close();
  }
}

/**
 * `readFileRange` over HTTP: one `Range: bytes=from-(to-1)` GET of `url` (a `ctx.storage.getUrl` URL: R2 presigned or
 * the Worker's `/api/storage/get`, both honour ranges). The body is read as a stream and never past the span: a `206`
 * is checked only on the bytes read until the span is complete (a short body, or a piece that carries the span's end
 * and more, is refused; bytes a later piece would bring are cancelled unread, never inspected), and a `Content-Range`,
 * when present, must name that span; a `200` that ignored the range is skipped to `from`, read to `to` and cancelled
 * there. Memory: the span, whatever the server sends.
 */
export function fetchFileRange(url: string, ref: E2eeFileRef, start: number, end: number, o: { fetch?: typeof fetch; signal?: AbortSignal; provider?: CryptoProvider } = {}): Promise<Bytes> {
  const doFetch = o.fetch ?? globalThis.fetch.bind(globalThis);
  return readFileRange(
    ref,
    start,
    end,
    async (from, to) => {
      // (Redirects are followed: the request carries no more than the URL, and the bytes are checked against `ref`.)
      const res = await doFetch(url, { headers: { range: `bytes=${from}-${to - 1}` }, ...(o.signal ? { signal: o.signal } : {}) });
      if (res.status !== 206 && res.status !== 200) {
        await res.body?.cancel().catch(() => undefined);
        throw invalidInput("range", "mismatch");
      }
      if (res.status === 206) {
        const cr = res.headers.get("content-range");
        const m = cr === null ? null : /^bytes (\d+)-(\d+)\/(\d+|\*)$/.exec(cr.trim());
        if (cr !== null && (!m || Number(m[1]) !== from || Number(m[2]) !== to - 1)) {
          await res.body?.cancel().catch(() => undefined);
          throw invalidInput("range", "mismatch");
        }
      }
      return readSpan(res.body, res.status === 206 ? 0 : from, to - from, res.status === 206);
    },
    o.provider ? { provider: o.provider } : {},
  );
}

/**
 * `want` bytes of `body` after skipping `skip`, read chunk by chunk (never more than that in memory). `exact`: bytes
 * past the span in the piece that completes it are an error (a `206` longer than asked, as far as it was read; bytes
 * in a later piece are never read, so not checked); otherwise the rest is cancelled unread. Once the
 * span is complete it returns at once, without waiting for the end of the body: a server that sends the span and then
 * stalls cannot hang the read (with or without a `signal`), and what it would send after is cancelled unread. Short:
 * what came (the caller checks the length).
 */
async function readSpan(body: ReadableStream<Uint8Array> | null, skip: number, want: number, exact: boolean): Promise<Uint8Array> {
  const out = new Uint8Array(want);
  if (!body) return out.subarray(0, 0);
  const reader = body.getReader();
  let at = 0;
  let skipped = 0;
  try {
    for (;;) {
      const r = await reader.read();
      if (r.done) return out.subarray(0, at);
      let piece = r.value;
      if (!(piece instanceof Uint8Array)) throw invalidInput("range", "mismatch");
      if (skipped < skip) {
        const drop = Math.min(skip - skipped, piece.length);
        skipped += drop;
        piece = piece.subarray(drop);
      }
      if (at + piece.length > want) {
        if (exact) throw invalidInput("range", "mismatch");
        out.set(piece.subarray(0, want - at), at);
        return out;
      }
      out.set(piece, at);
      at += piece.length;
      if (at === want) return out;
    }
  } finally {
    // Not awaited: the cancel of a stalled body may itself never settle.
    void reader.cancel().catch(() => undefined);
  }
}

// ------------------------------------------------------------------------------------------------ thumbnails

/** What `makeThumbnail` needs of the platform (the browser's by default; injectable for tests and Workers). */
export type ThumbnailPlatform = {
  createImageBitmap(image: Blob): Promise<{ width: number; height: number; close?(): void }>;
  canvas(width: number, height: number): { getContext(kind: "2d"): { drawImage(image: unknown, x: number, y: number, w: number, h: number): void } | null; convertToBlob(o: { type: string; quality?: number }): Promise<Blob> };
};

function browserPlatform(): ThumbnailPlatform | null {
  const g = globalThis as { createImageBitmap?: ThumbnailPlatform["createImageBitmap"]; OffscreenCanvas?: new (w: number, h: number) => ReturnType<ThumbnailPlatform["canvas"]> };
  if (typeof g.createImageBitmap !== "function" || typeof g.OffscreenCanvas !== "function") return null;
  const Canvas = g.OffscreenCanvas;
  return { createImageBitmap: (b) => g.createImageBitmap!(b), canvas: (w, h) => new Canvas(w, h) };
}

/**
 * A thumbnail made on the client (never by the server: it would see the image), to keep inside the reference:
 * the image scaled to fit `maxSize` (default 320 px), encoded as `type` (default WebP), smaller (quality, then size)
 * until it fits `FILE_LIMITS.thumbnail`. `E2eeUnsupported { what: "thumbnail" }` without `createImageBitmap` and
 * `OffscreenCanvas` (pass `platform` there), `E2eeInvalidInput { what: "thumbnail" }` for an image it cannot decode.
 */
export async function makeThumbnail(image: Blob, o: { maxSize?: number; type?: string; quality?: number; platform?: ThumbnailPlatform } = {}): Promise<E2eeThumbnail> {
  const platform = o.platform ?? browserPlatform();
  if (!platform) throw fail("E2eeUnsupported", { what: "thumbnail" });
  const type = o.type ?? "image/webp";
  let bitmap: Awaited<ReturnType<ThumbnailPlatform["createImageBitmap"]>>;
  try {
    bitmap = await platform.createImageBitmap(image);
  } catch {
    throw invalidInput("thumbnail", "format");
  }
  try {
    let max = Math.max(16, Math.min(1024, Math.floor(o.maxSize ?? 320)));
    let quality = o.quality ?? 0.8;
    for (let attempt = 0; attempt < 6; attempt++) {
      const scale = Math.min(1, max / Math.max(bitmap.width, bitmap.height));
      const width = Math.max(1, Math.round(bitmap.width * scale));
      const height = Math.max(1, Math.round(bitmap.height * scale));
      const canvas = platform.canvas(width, height);
      const g = canvas.getContext("2d");
      if (!g) throw fail("E2eeUnsupported", { what: "thumbnail" });
      g.drawImage(bitmap, 0, 0, width, height);
      const data = new Uint8Array(await (await canvas.convertToBlob({ type, quality })).arrayBuffer());
      if (data.length <= FILE_LIMITS.thumbnail) return { type, data, width, height };
      // Too big: lower the quality first, then the size.
      if (quality > 0.5) quality -= 0.15;
      else max = Math.floor(max * 0.7);
    }
    throw invalidInput("thumbnail", "length");
  } finally {
    bitmap.close?.();
  }
}

// ------------------------------------------------------------------------------------------------ upload

/** What `uploadEncryptedFile` needs of an `EmberClient` (structural: no runtime import of the client). */
export type EncryptedFilesClient = {
  mutation(fn: never, args: never, opts?: never): Promise<unknown>;
  files: {
    url(path: string): string;
    upload(data: Uint8Array | Blob, opts?: Record<string, unknown>): Promise<{ storageId: string; sha256?: string | null }>;
  };
};

export type UploadEncryptedFileOptions = SealFileOptions & {
  /** The app's mutation returning `ctx.storage.generateUploadUrl(args)` (default `"storage:generateUploadUrl"`). */
  mutation?: unknown;
  args?: Record<string, unknown>;
  shard?: string;
  /** Kept inside the reference (encrypted with the document). */
  name?: string;
  type?: string;
  thumb?: E2eeThumbnail;
  /** Sealed bytes above which the upload is multipart (default 32 MiB). */
  multipartThreshold?: number;
  /** Parts in flight (default 3, 1 to 8; a value that is not a finite number: the default). */
  concurrency?: number;
  /** Attempts per part on a 5xx, a 429 or a network error (default 3, 1 to 10). */
  partAttempts?: number;
  fetch?: typeof fetch;
  /**
   * Cancels the upload: it rejects with the signal's reason at once, even while the source stalls (a small file being
   * read into memory, or a multipart upload), and a multipart upload is aborted on the server. The source's teardown
   * (a stream's cancel, an iterator's `return()`) is started but not awaited: a source that must close something at a
   * known time should watch this signal itself.
   */
  signal?: AbortSignal;
  /** Sealed bytes sent so far, non-decreasing, ending at `total` (when, and how often, it is called is not part of the contract). */
  onProgress?: (p: { loaded: number; total: number }) => void;
};

const DEFAULT_PART_SIZE = 10 * 1024 * 1024;
/** R2's (and S3's) part limit of a multipart upload. */
const MAX_PARTS = 10_000;
/** The largest part the client buffers (`(concurrency + 1) × partSize` in memory), unless the file needs larger to fit `MAX_PARTS`. */
const MAX_PART_SIZE = 32 * 1024 * 1024;
/**
 * The largest part size a server may give for `total` sealed bytes: 32 MiB, or twice the smallest size that fits
 * `MAX_PARTS` (the server's `partPlan` doubles 10 MiB until the parts fit, so its size is below that). Memory stays
 * `(concurrency + 1) × partSize`: up to 4 × 32 MiB at the default concurrency for files up to ~156 GiB, then about
 * `8 × total / 10 000` (e.g. 4 × 80 MiB for 400 GiB).
 */
const maxPartSize = (total: number) => Math.max(MAX_PART_SIZE, 2 * Math.ceil(total / MAX_PARTS));
/** A multipart `abort` sent after a failure: its own signal (the caller's may be the reason it failed), bounded. */
const ABORT_TIMEOUT_MS = 10_000;
const abortSignal = (): AbortSignal | undefined => (typeof AbortSignal !== "undefined" && typeof AbortSignal.timeout === "function" ? AbortSignal.timeout(ABORT_TIMEOUT_MS) : undefined);
const finiteOr = (x: number | undefined, d: number) => (typeof x === "number" && Number.isFinite(x) ? x : d);

/**
 * Seals and uploads a file, returning the reference to put in the document's encrypted fields (its `id` then lands in
 * `_e2ee.files`). The server gets the sealed object under `E2EE_FILE_CONTENT_TYPE`; name, type and thumbnail go only
 * in the reference.
 */
export async function uploadEncryptedFile(client: EncryptedFilesClient, source: Source, o: UploadEncryptedFileOptions = {}): Promise<E2eeFileRef> {
  const meta = { ...(o.name !== undefined ? { name: o.name } : {}), ...(o.type !== undefined ? { type: o.type } : {}), ...(o.thumb !== undefined ? { thumb: o.thumb } : {}) };
  const sealOpts: SealFileOptions = { ...(o.size !== undefined ? { size: o.size } : {}), ...(o.chunkSize !== undefined ? { chunkSize: o.chunkSize } : {}), ...(o.provider ? { provider: o.provider } : {}) };
  const size = sizeOf(source, o.size);
  const sealedSize = sealedFileSize(size, o.chunkSize ?? FILE_CHUNK_SIZE);
  const common = { ...(o.mutation !== undefined ? { mutation: o.mutation } : {}), ...(o.args ? { args: o.args } : {}), ...(o.shard ? { shard: o.shard } : {}), ...(o.fetch ? { fetch: o.fetch } : {}), ...(o.signal ? { signal: o.signal } : {}), ...(o.onProgress ? { onProgress: o.onProgress } : {}) };
  if (sealedSize <= (o.multipartThreshold ?? FILE_LIMITS.multipartThreshold)) {
    const bytes = source instanceof Uint8Array || (typeof Blob !== "undefined" && source instanceof Blob) ? source : await collect(source, size, o.signal);
    const s = await sealFileBytes(bytes, sealOpts);
    const up = await client.files.upload(s.sealed, { ...common, contentType: E2EE_FILE_CONTENT_TYPE, sha256: s.sha256, multipartThreshold: Number.MAX_SAFE_INTEGER });
    if (typeof up?.storageId !== "string" || (up.sha256 && up.sha256 !== s.sha256)) throw invalidInput("upload", "mismatch");
    return fileRef(s.file, { storageId: up.storageId, sha256: s.sha256 }, meta);
  }
  return multipart(client, source, sealOpts, o, meta);
}

/**
 * A small stream source read into memory (exactly `size` bytes), stopped by `signal`: the caller's abort rejects with
 * its reason at once, even while the source stalls in a read (CodeRabbit r4733696654). The source's teardown is then
 * started, not awaited (see `fireTeardown`).
 */
async function collect(source: Source, size: number, signal: AbortSignal | undefined): Promise<Uint8Array> {
  const out = new Uint8Array(size);
  let at = 0;
  const upstream: Upstream = {};
  const chunks = plainChunks(source, size, FILE_CHUNK_SIZE, upstream);
  try {
    for (;;) {
      const r = await untilAborted(chunks.next(), signal);
      if (r.done) return out;
      out.set(r.value, at);
      at += r.value.length;
    }
  } catch (e) {
    fireTeardown(upstream.cancel?.(e), chunks.return(undefined));
    throw e;
  }
}

/** The caller's abort reason (a signal aborted without one: the upload's own error). */
const abortReason = (signal: AbortSignal) => signal.reason ?? invalidInput("upload", "mismatch");

/** `p`, or a rejection with the signal's reason as soon as it aborts (the listener is dropped once either settles). */
function untilAborted<T>(p: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return p;
  if (signal.aborted) {
    p.catch(() => undefined);
    return Promise.reject(abortReason(signal));
  }
  return new Promise<T>((resolve, reject) => {
    const l = () => reject(abortReason(signal));
    signal.addEventListener("abort", l, { once: true });
    p.then(
      (x) => (signal.removeEventListener("abort", l), resolve(x)),
      (e) => (signal.removeEventListener("abort", l), reject(e)),
    );
  });
}

/** Waits `ms`, or rejects with the signal's reason as soon as it aborts (the timer and the listener are dropped). */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) return Promise.reject(abortReason(signal));
  return new Promise<void>((resolve, reject) => {
    const l = () => (clearTimeout(t), reject(abortReason(signal)));
    const t = setTimeout(() => (signal.removeEventListener("abort", l), resolve()), ms);
    signal.addEventListener("abort", l, { once: true });
  });
}

/**
 * Starts a source's teardown and never waits for it: an async iterator's `return()` queues behind a `next()` that
 * stalls, and a `ReadableStream`'s cancel callback may never settle, so awaiting either could keep an upload from
 * rejecting and its multipart `abort` from going out (CodeRabbit r4733696666). A source that must tear down at a known
 * time (close a file handle, a socket) should watch the upload's `signal` itself.
 */
function fireTeardown(...steps: Array<Promise<unknown> | undefined>): void {
  for (const p of steps) p?.catch(() => undefined);
}

async function multipart(client: EncryptedFilesClient, source: Source, sealOpts: SealFileOptions, o: UploadEncryptedFileOptions, meta: { name?: string; type?: string; thumb?: E2eeThumbnail }): Promise<E2eeFileRef> {
  const send = o.fetch ?? globalThis.fetch.bind(globalThis);
  // The upload's token goes to the address of the ticket and to no other: a redirect is a refusal, also when the `fetch`
  // followed it all the same (React Native's own knows no `redirect`) and another address took the parts.
  let away = false;
  const doFetch = async (url: string, init: RequestInit) => {
    const res = await send(url, { ...init, redirect: "manual" });
    if (redirected(res, url, !o.fetch)) {
      away = true;
      throw invalidInput("upload", "mismatch");
    }
    return res;
  };
  const s = sealFileStream(source, sealOpts);
  const total = s.file.sealedSize;
  // Bound: `EmberClient.mutation` is a class method that reads `this` (CodeRabbit r4733696655; a closure fake hid it).
  const call = client.mutation.bind(client) as unknown as (fn: unknown, args: Record<string, unknown>, opts?: { shard: string }) => Promise<unknown>;
  type Ticket = { storageId?: unknown; token?: unknown; shard?: unknown; multipart?: { partSize?: number } };
  // The ticket wait honours the caller's abort too (CodeRabbit r4733881538): checked before the mutation, and the
  // wait rejects with the signal's reason as soon as it aborts (a slow or stalled mutation never holds it back).
  let ticket: Ticket;
  try {
    if (o.signal?.aborted) throw abortReason(o.signal);
    ticket = (await untilAborted(call(o.mutation ?? "storage:generateUploadUrl", { ...(o.args ?? {}), contentType: E2EE_FILE_CONTENT_TYPE, size: total, multipart: true }, ...(o.shard ? [{ shard: o.shard }] : [])), o.signal)) as Ticket;
  } catch (e) {
    zeroize(s.file.key);
    fireTeardown(s.stream.cancel());
    throw e;
  }
  if (!ticket || typeof ticket.storageId !== "string" || typeof ticket.token !== "string" || typeof ticket.shard !== "string" || !ticket.multipart) throw invalidInput("upload", "format");
  const auth = { shard: ticket.shard, storageId: ticket.storageId, token: ticket.token };
  const post = async (body: Record<string, unknown>, signal: AbortSignal | undefined = o.signal): Promise<Record<string, unknown>> => {
    const res = await doFetch(client.files.url("/api/storage/multipart"), { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify({ ...auth, ...body }), ...(signal ? { signal } : {}) });
    if (!res.ok) throw invalidInput("upload", "mismatch");
    return (await res.json()) as Record<string, unknown>;
  };
  const guess = Math.max(1, Math.ceil(total / (ticket.multipart.partSize || DEFAULT_PART_SIZE)));
  const created = await post({ op: "create", partNumbers: Array.from({ length: Math.min(100, guess) }, (_, i) => i + 1) });
  const uploadId = created.uploadId;
  const partSize = typeof created.partSize === "number" ? created.partSize : (ticket.multipart.partSize ?? DEFAULT_PART_SIZE);
  if (typeof uploadId !== "string") throw invalidInput("upload", "format");
  // A part size the server gives is bounded (memory: `(concurrency + 1) × partSize`), and the parts fit R2's limit.
  const count = Number.isSafeInteger(partSize) && partSize >= 1 ? Math.max(1, Math.ceil(total / partSize)) : 0;
  if (count < 1 || partSize > maxPartSize(total) || count > MAX_PARTS) {
    await post({ op: "abort", uploadId }, abortSignal()).catch(() => undefined);
    zeroize(s.file.key);
    fireTeardown(s.stream.cancel());
    throw invalidInput("upload", "range");
  }
  const urls = new Map<number, string>();
  for (const p of Array.isArray(created.partUrls) ? (created.partUrls as Array<{ partNumber?: unknown; url?: unknown }>) : []) if (Number.isInteger(p?.partNumber) && typeof p?.url === "string") urls.set(p.partNumber as number, p.url);
  // The upload's own cancellation: the caller's abort, a failed part or a refusal cancels every part request in flight
  // (a stalled sibling must not hold the cleanup back); the multipart `abort` has a signal of its own.
  const parts = new AbortController();
  const urlFor = async (n: number): Promise<string> => {
    if (!urls.has(n)) {
      const asked = Array.from({ length: Math.min(100, count - n + 1) }, (_, i) => n + i).filter((x) => !urls.has(x));
      const r = (await post({ op: "parts", uploadId, partNumbers: asked }, parts.signal)) as { parts?: Array<{ partNumber: number; url: string }> };
      for (const p of r.parts ?? []) urls.set(p.partNumber, p.url);
    }
    const u = urls.get(n);
    if (!u) throw invalidInput("upload", "format");
    return client.files.url(u);
  };
  const attempts = Math.max(1, Math.min(10, Math.floor(finiteOr(o.partAttempts, 3))));
  const etags: Array<{ partNumber: number; etag: string }> = [];
  let loaded = 0;
  let failed = false;
  const put = async (n: number, body: Uint8Array): Promise<void> => {
    for (let attempt = 1; ; attempt++) {
      let res: Response | undefined;
      try {
        res = await doFetch(await urlFor(n), { method: "PUT", body: body as BodyInit, signal: parts.signal });
      } catch (e) {
        if (parts.signal.aborted || away) throw e; // (a redirect: the same again, with the part)
      }
      if (res?.ok) {
        const etag = res.headers.get("etag") ?? ((await res.json().catch(() => ({}))) as { etag?: string }).etag;
        if (!etag) throw invalidInput("upload", "format");
        etags.push({ partNumber: n, etag });
        loaded += body.length;
        o.onProgress?.({ loaded, total });
        return;
      }
      const again = (!res || res.status === 429 || res.status >= 500) && !failed && attempt < attempts;
      await res?.body?.cancel().catch(() => undefined);
      if (!again) throw invalidInput("upload", "mismatch");
      // The backoff ends as soon as the upload is cancelled (CodeRabbit r4733881540): no part job sleeps past it.
      await delay(Math.min(8000, 250 * 2 ** attempt), parts.signal);
    }
  };
  const concurrency = Math.max(1, Math.min(8, Math.floor(finiteOr(o.concurrency, 3))));
  const inFlight = new Set<Promise<void>>();
  // Every part scheduled, awaited before `complete`: one that failed after it left `inFlight` still fails the upload.
  const scheduled: Array<Promise<void>> = [];
  // A failed part or the caller's abort stops the read loop at once, even while the source stalls in `read()`.
  // Each wait registers its own listener and drops it once settled: nothing accumulates on a shared promise (a race
  // against one would keep every read's chunk reachable until the upload ends).
  let stopReason: { e: unknown } | undefined;
  const stopListeners = new Set<(e: unknown) => void>();
  const stop = (e: unknown) => {
    if (stopReason) return;
    stopReason = { e };
    if (!parts.signal.aborted) parts.abort(e);
    for (const l of [...stopListeners]) l(e);
    stopListeners.clear();
  };
  const orStop = <T>(p: Promise<T>): Promise<T> => {
    if (stopReason) {
      p.catch(() => undefined);
      return Promise.reject(stopReason.e);
    }
    return new Promise<T>((resolve, reject) => {
      const l = (e: unknown) => reject(e);
      stopListeners.add(l);
      p.then(
        (x) => (stopListeners.delete(l), resolve(x)),
        (e) => (stopListeners.delete(l), reject(e)),
      );
    });
  };
  const onAbort = () => stop(o.signal?.reason ?? invalidInput("upload", "mismatch"));
  if (o.signal?.aborted) onAbort();
  else o.signal?.addEventListener("abort", onAbort, { once: true });
  const reader = s.stream.getReader();
  try {
    // Parts are cut from the sealed stream in order; each is sealed once and kept until sent (a retry resends it).
    let part = new Uint8Array(Math.min(partSize, total));
    let at = 0;
    let n = 1;
    for (;;) {
      const r = await orStop(reader.read());
      if (r.done) break;
      let p = 0;
      while (p < r.value.length) {
        if (part.length === 0) throw invalidInput("upload", "length");
        const take = Math.min(part.length - at, r.value.length - p);
        part.set(r.value.subarray(p, p + take), at);
        at += take;
        p += take;
        if (at < part.length) continue;
        while (inFlight.size >= concurrency) await orStop(Promise.race(inFlight));
        const job = put(n, part).catch((e) => {
          failed = true;
          stop(e);
          throw e;
        });
        const tracked = job.finally(() => inFlight.delete(tracked));
        tracked.catch(() => undefined);
        inFlight.add(tracked);
        scheduled.push(tracked);
        n++;
        const left = total - (n - 1) * partSize;
        part = new Uint8Array(Math.max(0, Math.min(partSize, left)));
        at = 0;
        if (failed) throw invalidInput("upload", "mismatch");
      }
    }
    await orStop(Promise.all(scheduled));
    if (failed) throw invalidInput("upload", "mismatch");
    if (n - 1 !== count || etags.length !== count) throw invalidInput("upload", "length");
    const sha = await s.sha256;
    const done = (await post({ op: "complete", uploadId, parts: etags.sort((a, b) => a.partNumber - b.partNumber) })) as { file?: { sha256?: string | null } };
    if (done.file?.sha256 && done.file.sha256 !== sha) throw invalidInput("upload", "mismatch");
    return fileRef(s.file, { storageId: ticket.storageId, sha256: sha }, meta);
  } catch (e) {
    failed = true;
    // The source's teardown is started, not awaited (`fireTeardown`): a source stalled in `next()` would otherwise
    // hold the multipart `abort` and this rejection back for good.
    fireTeardown(reader.cancel());
    // Cancel the parts still in flight first: waiting for a stalled one would hold the abort back.
    if (!parts.signal.aborted) parts.abort(e);
    await Promise.allSettled(scheduled);
    await post({ op: "abort", uploadId }, abortSignal()).catch(() => undefined);
    zeroize(s.file.key);
    throw e;
  } finally {
    o.signal?.removeEventListener("abort", onAbort);
  }
}
