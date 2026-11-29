/**
 * Opt-in persistent search index (`persistentEncryptedIndex`, docs/design/e2ee.md §8.2 item 4, for >100k documents):
 * the in-memory FTS5 database (`fts.ts`) checkpointed to OPFS as AES-256-GCM pages, so a reload restores the index
 * instead of decrypting the whole corpus again. Not one plaintext byte is written: every page is sealed before it
 * leaves RAM.
 *
 * Layout (names in a `BlobStore`, by default an OPFS directory):
 *   <name>.m          the manifest: { size, pageSize, pages: [{ ver, h }] } sealed under the manifest key
 *   <name>.p<i>.<ver> page i of the database image, version ver: IV (12) ‖ AES-256-GCM(page)
 * Each page's AAD binds `(name, i, ver)`, and the manifest (itself authenticated) binds every page's version and the
 * SHA-256 of its blob: a page moved, replayed from another version or swapped with another file fails. A checkpoint
 * rewrites only the pages whose plaintext changed (their digests are kept in RAM, never on disk), writes them under
 * a new version, then the manifest, then deletes the superseded blobs: a crash in between leaves the previous
 * checkpoint whole. A manifest replayed as a whole with its own pages (the disk rolled back) is not detected: the
 * index comes back older, and the incremental updates and the backfill's watermarks bring it forward again.
 *
 * Deviation from §8.2 ("VFS cifrado por página"): this is a checkpointed image, not a live SQLite VFS. SQLite still
 * runs on `:memory:` (the default path, unchanged); the persistence is a periodic, page-granular, encrypted snapshot
 * of it (`FtsPort.checkpoint()`), which needs no VFS plumbing in the Worker and keeps the zero-plaintext-at-rest
 * property the same way.
 *
 * Key: 32 bytes the app keeps as safely as its other device secrets (`deriveSearchIndexKey` from a secret of the
 * custody: never the Scope Keys, never stored next to the index). Locking forgets it (`forget()`); the encrypted
 * files stay (ciphertext) unless the app removes them (`destroy()`).
 */
import { aesGcmDecrypt, aesGcmEncrypt, GCM_IV_LENGTH } from "../crypto/aes.ts";
import { concat, constantTimeEqual, fromUtf8, hex, utf8, zeroize, type Bytes } from "../crypto/bytes.ts";
import { hkdf, sha256 } from "../crypto/hkdf.ts";
import { randomBytes, type CryptoProvider } from "../crypto/provider.ts";
import { assertBytes, decryptFailed, invalidInput, locked } from "../errors.ts";

/** Where the sealed pages live: an OPFS directory (`opfsBlobStore`), memory (tests), or anything with these calls. */
export interface BlobStore {
  get(name: string): Promise<Uint8Array | null>;
  put(name: string, bytes: Uint8Array): Promise<void>;
  delete(name: string): Promise<void>;
  list(): Promise<string[]>;
}

/** The persistence of one index database (what `serveMemoryFts({ persistence })` / `inlineFts` take per key). */
export interface EncryptedIndexStore {
  /** The image of the last checkpoint (decrypted, in RAM: the caller imports then zeroizes it), or null. */
  load(): Promise<Uint8Array | null>;
  /** Seals and writes the pages of `image` that changed since the last load / save. */
  save(image: Uint8Array): Promise<{ pages: number; written: number }>;
  /** Zeroizes the key (a lock): every later call fails. */
  forget(): void;
  /** Removes every blob of this index. */
  destroy(): Promise<void>;
}

const LABEL = "ember-e2ee:v1:search-index";
const NAME = /^[A-Za-z0-9_-]{1,64}$/;
export const SEARCH_INDEX_PAGE_SIZE = 64 * 1024;

/** A 32-byte index key from a device / custody secret (HKDF, its own label: never equal to a key derived elsewhere). */
export function deriveSearchIndexKey(secret: Uint8Array): Bytes {
  if (!(secret instanceof Uint8Array) || secret.length < 32) throw invalidInput("key", "length", { expected: 32, got: secret instanceof Uint8Array ? secret.length : 0 });
  return hkdf(secret, undefined, utf8(LABEL), 32);
}

/** Length-prefixed parts (4-byte big-endian length each). */
function framed(...parts: Uint8Array[]): Bytes {
  const out: Uint8Array[] = [];
  for (const p of parts) {
    const n = new Uint8Array(4);
    new DataView(n.buffer).setUint32(0, p.length);
    out.push(n, p);
  }
  return concat(...out);
}

type Manifest = { v: 1; size: number; pageSize: number; pages: { ver: number; h: string }[] };

/**
 * The encrypted persistence of the index `name` in `blobs` under `key` (32 bytes, copied; zeroize yours). Pass it to
 * `serveMemoryFts(self, open, { persistence: (key) => persistentEncryptedIndex({ blobs, key, name }) })`.
 */
export function persistentEncryptedIndex(o: { blobs: BlobStore; key: Uint8Array; name: string; pageSize?: number; provider?: CryptoProvider }): EncryptedIndexStore {
  assertBytes(o.key, 32, "key");
  if (typeof o.name !== "string" || !NAME.test(o.name)) throw invalidInput("search", "format");
  const pageSize = o.pageSize ?? SEARCH_INDEX_PAGE_SIZE;
  if (!Number.isSafeInteger(pageSize) || pageSize < 512 || pageSize > 1 << 24) throw invalidInput("length", "range");
  const name = o.name;
  const base = new Uint8Array(o.key);
  const pageKey: Bytes = hkdf(base, undefined, utf8(`${LABEL}:page:${name}`), 32);
  const manifestKey: Bytes = hkdf(base, undefined, utf8(`${LABEL}:manifest:${name}`), 32);
  zeroize(base);
  const opts = o.provider ? { provider: o.provider } : {};
  let gone = false;
  /** Per page of the last image loaded or saved: its version, the digest of its PLAINTEXT (RAM only) and blob hash. */
  let state: { ver: number; plain: Bytes; h: string }[] = [];
  const live = () => {
    if (gone) throw locked("cancelled");
  };
  const pageAad = (i: number, ver: number) => framed(utf8(`${LABEL}:page`), utf8(name), utf8(String(i)), utf8(String(ver)));
  const manifestAad = framed(utf8(`${LABEL}:manifest`), utf8(name));
  const blob = (i: number, ver: number) => `${name}.p${i}.${ver}`;

  const seal = async (key: Uint8Array, plain: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
    const iv = randomBytes(GCM_IV_LENGTH);
    return concat(iv, await aesGcmEncrypt(key, iv, plain, aad, opts));
  };
  const open = async (key: Uint8Array, b: Uint8Array, aad: Uint8Array): Promise<Bytes> => {
    if (b.length < GCM_IV_LENGTH + 16) throw decryptFailed({ stage: "search" });
    return aesGcmDecrypt(key, b.subarray(0, GCM_IV_LENGTH), b.subarray(GCM_IV_LENGTH), aad, opts);
  };

  return {
    async load() {
      live();
      const m = await o.blobs.get(`${name}.m`);
      if (!m) return null;
      const manifest = JSON.parse(fromUtf8(await open(manifestKey, m, manifestAad))) as Manifest;
      live();
      if (manifest.v !== 1 || manifest.pageSize !== pageSize || !Array.isArray(manifest.pages) || !Number.isSafeInteger(manifest.size) || manifest.size > manifest.pages.length * pageSize) throw decryptFailed({ stage: "search" });
      const image = new Uint8Array(manifest.size);
      const next: typeof state = [];
      try {
        for (let i = 0; i < manifest.pages.length; i++) {
          const p = manifest.pages[i]!;
          const b = await o.blobs.get(blob(i, p.ver));
          // The blob the manifest names, byte for byte (its hash is authenticated by the manifest).
          if (!b || !constantTimeEqual(utf8(hex(sha256(b))), utf8(p.h))) throw decryptFailed({ stage: "search" });
          const plain = await open(pageKey, b, pageAad(i, p.ver));
          live();
          image.set(plain.subarray(0, Math.max(0, Math.min(plain.length, manifest.size - i * pageSize))), i * pageSize);
          next.push({ ver: p.ver, plain: sha256(plain), h: p.h });
          zeroize(plain);
        }
      } catch (e) {
        image.fill(0);
        throw e;
      }
      state = next;
      return image;
    },

    async save(image) {
      live();
      const n = Math.ceil(image.length / pageSize);
      const next: typeof state = [];
      const superseded: string[] = [];
      let written = 0;
      for (let i = 0; i < n; i++) {
        const page = image.subarray(i * pageSize, Math.min(image.length, (i + 1) * pageSize));
        const d = sha256(page);
        const prev = state[i];
        if (prev && constantTimeEqual(prev.plain, d)) {
          next.push(prev);
          continue;
        }
        const ver = (prev?.ver ?? 0) + 1;
        const b = await seal(pageKey, page, pageAad(i, ver));
        live();
        await o.blobs.put(blob(i, ver), b);
        next.push({ ver, plain: d, h: hex(sha256(b)) });
        if (prev) superseded.push(blob(i, prev.ver));
        written++;
      }
      for (let i = n; i < state.length; i++) superseded.push(blob(i, state[i]!.ver));
      const manifest: Manifest = { v: 1, size: image.length, pageSize, pages: next.map((p) => ({ ver: p.ver, h: p.h })) };
      live();
      await o.blobs.put(`${name}.m`, await seal(manifestKey, utf8(JSON.stringify(manifest)), manifestAad));
      state = next;
      for (const s of superseded) await o.blobs.delete(s);
      return { pages: n, written };
    },

    forget() {
      gone = true;
      zeroize(pageKey, manifestKey);
      for (const p of state) zeroize(p.plain);
      state = [];
    },

    async destroy() {
      for (const f of await o.blobs.list()) if (f === `${name}.m` || f.startsWith(`${name}.p`)) await o.blobs.delete(f);
      state = [];
    },
  };
}

/** The part of an OPFS directory handle used here (`await navigator.storage.getDirectory()`, or a subdirectory). */
export interface OpfsDirectory {
  getFileHandle(name: string, o?: { create?: boolean }): Promise<{ getFile(): Promise<{ arrayBuffer(): Promise<ArrayBuffer> }>; createWritable(): Promise<{ write(b: Uint8Array): Promise<void>; close(): Promise<void> }> }>;
  removeEntry(name: string): Promise<void>;
  keys(): AsyncIterable<string>;
}

/** A `BlobStore` over an OPFS directory (main thread or Worker). */
export function opfsBlobStore(dir: OpfsDirectory): BlobStore {
  const missing = (e: unknown) => (e as { name?: string } | null)?.name === "NotFoundError";
  return {
    async get(n) {
      try {
        return new Uint8Array(await (await (await dir.getFileHandle(n)).getFile()).arrayBuffer());
      } catch (e) {
        if (missing(e)) return null;
        throw e;
      }
    },
    async put(n, b) {
      const w = await (await dir.getFileHandle(n, { create: true })).createWritable();
      await w.write(b);
      await w.close();
    },
    async delete(n) {
      try {
        await dir.removeEntry(n);
      } catch (e) {
        if (!missing(e)) throw e;
      }
    },
    async list() {
      const out: string[] = [];
      for await (const k of dir.keys()) out.push(k);
      return out;
    },
  };
}

/** A `BlobStore` in memory (tests; `files` shows what would be on disk). */
export function memoryBlobStore(): BlobStore & { readonly files: Map<string, Uint8Array> } {
  const files = new Map<string, Uint8Array>();
  return {
    files,
    get: async (n) => (files.has(n) ? new Uint8Array(files.get(n)!) : null),
    put: async (n, b) => void files.set(n, new Uint8Array(b)),
    delete: async (n) => void files.delete(n),
    list: async () => [...files.keys()],
  };
}
